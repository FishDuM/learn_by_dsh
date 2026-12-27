/**
 * Electron Main process security blueprint.
 * Keeps Electron runtime decoupled so this module compiles & tests cleanly in Node.
 */

export interface DesktopWebPreferences {
  readonly sandbox: true
  readonly contextIsolation: true
  readonly nodeIntegration: false
  readonly webSecurity: true
  readonly allowRunningInsecureContent: false
  readonly preload: string
}

export interface DesktopWindowOptions {
  readonly title: string
  readonly width: number
  readonly height: number
  readonly minWidth: number
  readonly minHeight: number
  readonly show: boolean
  readonly webPreferences: DesktopWebPreferences
}

export const DESKTOP_SECURITY_FLAGS = Object.freeze({
  sandbox: true as const,
  contextIsolation: true as const,
  nodeIntegration: false as const,
  webSecurity: true as const,
  allowRunningInsecureContent: false as const,
})

export const DEFAULT_ALLOWED_ORIGINS: readonly string[] = Object.freeze([
  'http://127.0.0.1',
  'http://localhost',
  'app://dsh-desktop',
])

export function createDesktopWindowOptions(preloadPath: string): DesktopWindowOptions {
  return {
    title: 'dsh Desktop',
    width: 1280,
    height: 820,
    minWidth: 840,
    minHeight: 560,
    show: false,
    webPreferences: {
      ...DESKTOP_SECURITY_FLAGS,
      preload: preloadPath,
    },
  }
}

/**
 * Origin guard blocking dangerous schemes (`javascript:`, `data:`, `file:`)
 * and any external origins not explicitly whitelisted.
 */
export function isAllowedNavigationOrigin(
  targetUrl: string,
  allowedOrigins: readonly string[] = DEFAULT_ALLOWED_ORIGINS,
): boolean {
  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    return false
  }

  if (parsed.protocol === 'javascript:' || parsed.protocol === 'data:' || parsed.protocol === 'file:') {
    return false
  }

  if (parsed.protocol === 'app:') {
    const appOrigin = `${parsed.protocol}//${parsed.hostname}`
    return allowedOrigins.includes(appOrigin)
  }

  return allowedOrigins.some((allowed) => {
    try {
      const allowedUrl = new URL(allowed)
      if (allowedUrl.port !== '') {
        return parsed.origin === allowedUrl.origin
      }
      return parsed.protocol === allowedUrl.protocol && parsed.hostname === allowedUrl.hostname
    } catch {
      return false
    }
  })
}

export interface MainProcessBlueprint {
  readonly windowOptions: DesktopWindowOptions
  readonly allowedOrigins: readonly string[]
  readonly canNavigate: (url: string) => boolean
  readonly onWindowOpen: (url: string) => { readonly action: 'deny' | 'allow' }
}

export function createMainProcessBlueprint(options: {
  readonly preloadPath: string
  readonly allowedOrigins?: readonly string[]
}): MainProcessBlueprint {
  const allowedOrigins = options.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS
  const canNavigate = (url: string): boolean => isAllowedNavigationOrigin(url, allowedOrigins)

  return Object.freeze({
    windowOptions: createDesktopWindowOptions(options.preloadPath),
    allowedOrigins,
    canNavigate,
    onWindowOpen: (_url: string): { readonly action: 'deny' | 'allow' } => ({
      action: 'deny',
    }),
  })
}
