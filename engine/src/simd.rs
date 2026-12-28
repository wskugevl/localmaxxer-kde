pub use std::arch::x86_64::*;

macro_rules! dot_scaled {
    ($w:expr, $x:expr, $s:expr) => {
        _mm256_madd_epi16(_mm256_maddubs_epi16($w, $x), $s)
    };
}

pub(crate) use dot_scaled;

pub fn ready() -> bool {
    is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma") && is_x86_feature_detected!("f16c")
}
