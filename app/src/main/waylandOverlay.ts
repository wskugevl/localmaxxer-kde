export interface WaylandOverlayOpts {
  w: number;
  h: number;
  focusable: boolean;
  clickThrough: boolean;
  title?: string;
}

export function isWaylandSession(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.XDG_SESSION_TYPE === 'wayland') return true;
  return Boolean(env.WAYLAND_DISPLAY && env.WAYLAND_DISPLAY.length > 0);
}

export function isNativeWaylandOzone(env: NodeJS.ProcessEnv = process.env): boolean {
  return isWaylandSession(env);
}

export function configureWaylandSwitches(
  appLike: { commandLine: { hasSwitch(name: string): boolean; getSwitchValue(name: string): string; appendSwitch(name: string, value?: string): void } },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isNativeWaylandOzone(env)) return false;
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

export function shouldShowFullscreenGlow(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isWaylandSession(env)) return true;
  return env.LMX_WAYLAND_GLOW === '1';
}

export function useNativeAppRegionDrag(env: NodeJS.ProcessEnv = process.env): boolean {
  return isNativeWaylandOzone(env);
}

export function waylandOverlayWindowOpts(o: WaylandOverlayOpts): Record<string, unknown> {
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
    show: false,
    title: o.title ?? 'PC Maxxer',
  };
}
