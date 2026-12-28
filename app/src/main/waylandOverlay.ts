export interface WaylandOverlayOpts {
  w: number;
  h: number;
  focusable: boolean;
  clickThrough: boolean;
  title?: string;
}

export function isWaylandSession(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): boolean {
  if (platform !== 'linux') return false;
  if (env.XDG_SESSION_TYPE === 'wayland') return true;
  return Boolean(env.WAYLAND_DISPLAY && env.WAYLAND_DISPLAY.length > 0);
}

export function isNativeWaylandOzone(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
  platform: string = process.platform,
): boolean {
  if (!isWaylandSession(env, platform)) return false;
  if ((env.LMX_OZONE ?? '').toLowerCase() === 'x11') return false;
  if (argv.some((a) => a === '--ozone-platform=x11')) return false;
  return true;
}

export function configureWaylandSwitches(
  appLike: { commandLine: { hasSwitch(name: string): boolean; getSwitchValue(name: string): string; appendSwitch(name: string, value?: string): void } },
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
  platform: string = process.platform,
): boolean {
  if (!isNativeWaylandOzone(env, argv, platform)) return false;
  const cl = appLike.commandLine;
  if (!cl.hasSwitch('ozone-platform') && !cl.hasSwitch('ozone-platform-hint')) {
    cl.appendSwitch('ozone-platform-hint', 'auto');
  }
  if (!cl.hasSwitch('enable-transparent-visuals')) {
    cl.appendSwitch('enable-transparent-visuals');
  }
  const existing = cl.getSwitchValue('enable-features');
  const feats = existing ? existing.split(',').map((s) => s.trim()).filter(Boolean) : [];
  if (!feats.includes('WaylandWindowDecorations')) {
    feats.push('WaylandWindowDecorations');
    cl.appendSwitch('enable-features', feats.join(','));
  }
  return true;
}

export function shouldShowFullscreenGlow(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): boolean {
  if (!isWaylandSession(env, platform)) return true;
  return env.LMX_WAYLAND_GLOW === '1';
}

export function useNativeAppRegionDrag(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
  platform: string = process.platform,
): boolean {
  return isNativeWaylandOzone(env, argv, platform);
}

export function waylandOverlayWindowOpts(
  o: WaylandOverlayOpts,
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
  platform: string = process.platform,
): Record<string, unknown> {
  const mac = platform === 'darwin';
  const nativeWl = isNativeWaylandOzone(env, argv, platform);
  return {
    width: o.w,
    height: o.h,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    focusable: o.focusable,
    skipTaskbar: true,
    hasShadow: false,
    thickFrame: false,
    alwaysOnTop: true,
    // Omit X11 'toolbar' window type on native Wayland so KWin positions & focuses overlays cleanly.
    ...(mac ? { type: 'panel', enableLargerThanScreen: true } : nativeWl ? {} : { type: 'toolbar' }),
    show: false,
    title: o.title ?? 'PC Maxxer',
  };
}
