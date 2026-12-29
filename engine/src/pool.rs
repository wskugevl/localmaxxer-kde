use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

type Job = &'static (dyn Fn(usize) + Sync);

const SPIN: Duration = Duration::from_micros(50);

struct Shared {
    gen: AtomicU64,
    cursor: AtomicU64,
    completed: AtomicUsize,
    active: AtomicUsize,
    panicked: AtomicBool,
    slot: Mutex<Option<(u64, Job, usize)>>,
    wake: Condvar,
    spin: Duration,
    quit: AtomicBool,
}

struct ActiveGuard<'a>(&'a Shared);

impl Drop for ActiveGuard<'_> {
    fn drop(&mut self) {
        self.0.active.fetch_sub(1, Ordering::AcqRel);
    }
}

struct RunGuard<'a> {
    sh: &'a Shared,
    gen: u64,
    tasks: usize,
}

impl Drop for RunGuard<'_> {
    fn drop(&mut self) {
        self.sh.cursor.store(((self.gen & 0xFFFF_FFFF) << 32) | (self.tasks as u64 & 0xFFFF_FFFF), Ordering::Release);
        *self.sh.slot.lock().unwrap_or_else(|e| e.into_inner()) = None;
        let mut spins = 0u32;
        while self.sh.active.load(Ordering::Acquire) > 0 {
            spins += 1;
            if spins > 4096 {
                std::thread::yield_now();
            } else {
                std::hint::spin_loop();
            }
        }
    }
}

pub struct Pool {
    shared: Arc<Shared>,
    size: usize,
    workers: Vec<JoinHandle<()>>,
    gate: Mutex<()>,
}

fn claim(shared: &Shared, gen: u64, tasks: usize) -> Option<usize> {
    if shared.panicked.load(Ordering::Acquire) {
        return None;
    }
    let mut v = shared.cursor.load(Ordering::Acquire);
    loop {
        if v >> 32 != gen & 0xFFFF_FFFF || (v & 0xFFFF_FFFF) as usize >= tasks {
            return None;
        }
        match shared.cursor.compare_exchange_weak(v, v + 1, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => return Some((v & 0xFFFF_FFFF) as usize),
            Err(now) => v = now,
        }
    }
}

fn work(shared: &Shared, gen: u64, job: Job, tasks: usize) {
    let _active = ActiveGuard(shared);
    while let Some(i) = claim(shared, gen, tasks) {
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| job(i)));
        shared.completed.fetch_add(1, Ordering::AcqRel);
        if r.is_err() {
            shared.panicked.store(true, Ordering::Release);
            break;
        }
    }
}

impl Pool {
    fn new(size: usize) -> Pool {
        Pool::keen(size, SPIN)
    }

    pub fn keen(size: usize, spin: Duration) -> Pool {
        let shared = Arc::new(Shared {
            gen: AtomicU64::new(0),
            cursor: AtomicU64::new(0),
            completed: AtomicUsize::new(0),
            active: AtomicUsize::new(0),
            panicked: AtomicBool::new(false),
            slot: Mutex::new(None),
            wake: Condvar::new(),
            spin,
            quit: AtomicBool::new(false),
        });
        let workers = (1..size)
            .map(|_| {
                let shared = Arc::clone(&shared);
                std::thread::spawn(move || {
                    let mut seen = 0u64;
                    loop {
                        let start = Instant::now();
                        let mut spins = 0u32;
                        while shared.gen.load(Ordering::Acquire) == seen {
                            spins += 1;
                            if spins % 64 == 0 && start.elapsed() > shared.spin {
                                let mut slot = shared.slot.lock().unwrap_or_else(|e| e.into_inner());
                                while shared.gen.load(Ordering::Acquire) == seen {
                                    slot = shared.wake.wait(slot).unwrap_or_else(|e| e.into_inner());
                                }
                                break;
                            }
                            std::hint::spin_loop();
                        }
                        if shared.quit.load(Ordering::Acquire) {
                            return;
                        }
                        let current = *shared.slot.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some((gen, job, tasks)) = current {
                            seen = gen;
                            shared.active.fetch_add(1, Ordering::AcqRel);
                            // Re-check slot under same gen to avoid running after RunGuard cleared it.
                            let still = shared.slot.lock().unwrap_or_else(|e| e.into_inner()).map(|(g, _, _)| g == gen).unwrap_or(false);
                            if still {
                                work(&shared, gen, job, tasks);
                            } else {
                                shared.active.fetch_sub(1, Ordering::AcqRel);
                            }
                        } else {
                            seen = shared.gen.load(Ordering::Acquire);
                        }
                    }
                })
            })
            .collect();
        Pool { shared, size, workers, gate: Mutex::new(()) }
    }

    pub fn size(&self) -> usize {
        self.size
    }

    pub fn run<F: Fn(usize) + Sync>(&self, tasks: usize, f: F) {
        if tasks == 0 {
            return;
        }
        if tasks == 1 || self.size <= 1 {
            for i in 0..tasks {
                f(i);
            }
            return;
        }
        let _g = self.gate.lock().unwrap_or_else(|e| e.into_inner());
        let job: &(dyn Fn(usize) + Sync) = &f;
        let job: Job = unsafe { std::mem::transmute::<&(dyn Fn(usize) + Sync), Job>(job) };
        let sh = &self.shared;
        let gen = sh.gen.load(Ordering::Acquire) + 1;
        sh.panicked.store(false, Ordering::Release);
        sh.completed.store(0, Ordering::Release);
        sh.cursor.store((gen & 0xFFFF_FFFF) << 32, Ordering::Release);
        {
            let mut slot = sh.slot.lock().unwrap_or_else(|e| e.into_inner());
            *slot = Some((gen, job, tasks));
            sh.gen.store(gen, Ordering::Release);
        }
        let guard = RunGuard { sh, gen, tasks };
        sh.wake.notify_all();
        sh.active.fetch_add(1, Ordering::AcqRel);
        work(sh, gen, job, tasks);
        let mut spins = 0u32;
        while sh.completed.load(Ordering::Acquire) < tasks && !sh.panicked.load(Ordering::Acquire) {
            spins += 1;
            if spins > 4096 {
                std::thread::yield_now();
            } else {
                std::hint::spin_loop();
            }
        }
        drop(guard);
        let did_panic = sh.panicked.swap(false, Ordering::AcqRel);
        drop(_g);
        if did_panic {
            panic!("worker panicked during Pool::run");
        }
    }
}

impl Drop for Pool {
    fn drop(&mut self) {
        self.shared.quit.store(true, Ordering::Release);
        {
            let _slot = self.shared.slot.lock().unwrap_or_else(|e| e.into_inner());
            self.shared.gen.fetch_add(1, Ordering::AcqRel);
        }
        self.shared.wake.notify_all();
        for w in self.workers.drain(..) {
            let _ = w.join();
        }
    }
}

static POOL: OnceLock<Pool> = OnceLock::new();

pub fn init(size: usize) {
    let _ = POOL.set(Pool::new(size.max(1)));
}

pub fn get() -> &'static Pool {
    POOL.get_or_init(|| Pool::new(std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pool_recovers_from_task_panic_without_deadlock_or_uaf() {
        let pool = Pool::keen(4, Duration::from_micros(50));
        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            pool.run(8, |i| {
                if i == 3 {
                    panic!("intentional test panic");
                }
            });
        }));
        assert!(res.is_err());

        let sum = AtomicUsize::new(0);
        pool.run(16, |i| {
            sum.fetch_add(i + 1, Ordering::Relaxed);
        });
        assert_eq!(sum.load(Ordering::Relaxed), (16 * 17) / 2);
    }
}
