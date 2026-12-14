import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { Session, User } from '@supabase/supabase-js'
import { supabase } from '@/lib/supabaseClient'
import { ApiError, apiFetch } from '@/lib/api'
import { toast } from 'sonner'

const SESSION_ID_KEY = 'sr_admin_emp_session_id'
const INACTIVITY_LIMIT_MS = 60 * 60 * 1000 // 1 hour
const INACTIVITY_WARN_MS = 55 * 60 * 1000 // Warn at 55 minutes
const HEARTBEAT_INTERVAL_MS = 2 * 60 * 1000 // Heartbeat every 2 minutes while active

interface AuthContextValue {
  session: Session | null
  user: User | null
  role: string | null
  fullName: string | null
  permissions: string[]
  mustChangePassword: boolean
  accessDenied: string | null
  sessionNotice: string | null
  loading: boolean
  hasPermission: (permissionKey: string) => boolean
  signIn: (email: string, password: string) => Promise<{ error: string | null }>
  signOut: (reason?: string) => Promise<void>
  completePasswordSetup: (newPassword: string) => Promise<{ error: string | null }>
  clearSessionNotice: () => void
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [role, setRole] = useState<string | null>(null)
  const [fullName, setFullName] = useState<string | null>(null)
  const [permissions, setPermissions] = useState<string[]>([])
  const [mustChangePassword, setMustChangePassword] = useState(false)
  const [accessDenied, setAccessDenied] = useState<string | null>(null)
  const [sessionNotice, setSessionNotice] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const lastActivityRef = useRef<number>(Date.now())
  const warnedRef = useRef<boolean>(false)
  const expiringRef = useRef<boolean>(false)

  const getStoredSessionId = () => {
    try {
      return sessionStorage.getItem(SESSION_ID_KEY)
    } catch {
      return null
    }
  }

  const setStoredSessionId = (id: string | null) => {
    try {
      if (id) sessionStorage.setItem(SESSION_ID_KEY, id)
      else sessionStorage.removeItem(SESSION_ID_KEY)
    } catch {
      // ignore
    }
  }

  const clearLocalAuthState = useCallback(() => {
    setRole(null)
    setFullName(null)
    setPermissions([])
    setMustChangePassword(false)
    setAccessDenied(null)
    setStoredSessionId(null)
  }, [])

  const expireCurrentSession = useCallback(
    async (message: string, notifyServer = true) => {
      if (expiringRef.current) return
      expiringRef.current = true
      const sid = getStoredSessionId()
      if (notifyServer && sid) {
        await apiFetch('/auth/session/expire', {
          method: 'POST',
          body: JSON.stringify({ session_id: sid }),
        }).catch(() => {})
      }
      await supabase.auth.signOut().catch(() => {})
      clearLocalAuthState()
      setSessionNotice(message)
      expiringRef.current = false
    },
    [clearLocalAuthState]
  )

  const loadStaffProfile = useCallback(
    async (activeSession: Session | null) => {
      if (!activeSession) {
        clearLocalAuthState()
        setLoading(false)
        return
      }

      try {
        const res = await apiFetch('/auth/me')
        setRole(res.user?.role ?? null)
        setFullName(res.user?.full_name ?? null)
        setPermissions(Array.isArray(res.user?.permissions) ? res.user.permissions : [])
        setMustChangePassword(Boolean(res.user?.must_change_password))
        setAccessDenied(null)

        // Ensure an employee_sessions record exists for this browser session
        if (!getStoredSessionId()) {
          const started = await apiFetch('/auth/session/start', { method: 'POST' }).catch(() => null)
          if (started?.session_id) setStoredSessionId(started.session_id)
        }
        lastActivityRef.current = Date.now()
        warnedRef.current = false
      } catch (err) {
        if (err instanceof ApiError && err.status === 403) {
          setRole(null)
          setPermissions([])
          setMustChangePassword(false)
          setAccessDenied(err.message || 'This account does not have staff admin access.')
        } else {
          setRole(null)
          setPermissions([])
          setAccessDenied(null)
        }
      } finally {
        setLoading(false)
      }
    },
    [clearLocalAuthState]
  )

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session)
      loadStaffProfile(data.session)
    })

    const { data: subscription } = supabase.auth.onAuthStateChange((_event, newSession) => {
      setSession(newSession)
      loadStaffProfile(newSession)
    })

    return () => subscription.subscription.unsubscribe()
  }, [loadStaffProfile])

  // 1-Hour Sliding Inactivity Policy (active employees stay signed in; idle employees expire at 60m)
  useEffect(() => {
    if (!session || accessDenied) return

    const markActivity = () => {
      lastActivityRef.current = Date.now()
      warnedRef.current = false
    }

    const events = ['mousemove', 'keydown', 'click', 'scroll', 'touchstart'] as const
    for (const ev of events) window.addEventListener(ev, markActivity, { passive: true })

    // Check idle state every 30 seconds
    const idleCheck = setInterval(() => {
      const idleMs = Date.now() - lastActivityRef.current
      if (idleMs >= INACTIVITY_LIMIT_MS) {
        expireCurrentSession('Your session expired after 1 hour of inactivity. Please sign in again.', true)
      } else if (idleMs >= INACTIVITY_WARN_MS && !warnedRef.current) {
        warnedRef.current = true
        toast.warning('Session expiring in 5 minutes due to inactivity. Move or click to stay signed in, and save any unsaved work.')
      }
    }, 30_000)

    // Sliding heartbeat every 2 minutes when employee has been active
    const heartbeat = setInterval(async () => {
      const sid = getStoredSessionId()
      if (!sid) return
      const idleMs = Date.now() - lastActivityRef.current
      if (idleMs >= HEARTBEAT_INTERVAL_MS * 2) return // Don't extend session if user is idle

      try {
        await apiFetch('/auth/session/heartbeat', {
          method: 'POST',
          body: JSON.stringify({ session_id: sid }),
        })
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          expireCurrentSession(err.message || 'Your session has ended. Please sign in again.', false)
        }
      }
    }, HEARTBEAT_INTERVAL_MS)

    return () => {
      for (const ev of events) window.removeEventListener(ev, markActivity)
      clearInterval(idleCheck)
      clearInterval(heartbeat)
    }
  }, [session, accessDenied, expireCurrentSession])

  const hasPermission = useCallback(
    (permissionKey: string) => {
      if (permissions.includes('*')) return true
      return permissions.includes(permissionKey)
    },
    [permissions]
  )

  async function signIn(email: string, password: string) {
    setSessionNotice(null)
    const { error } = await supabase.auth.signInWithPassword({ email, password })
    if (error) {
      apiFetch('/auth/log-failed-login', {
        method: 'POST',
        body: JSON.stringify({ email, reason: error.message }),
      }).catch(() => {})
      return { error: error.message }
    }
    const started = await apiFetch('/auth/session/start', { method: 'POST' }).catch(() => null)
    if (started?.session_id) setStoredSessionId(started.session_id)
    lastActivityRef.current = Date.now()
    return { error: null }
  }

  async function signOut(reason?: string) {
    const sid = getStoredSessionId()
    if (sid) {
      await apiFetch('/auth/session/logout', {
        method: 'POST',
        body: JSON.stringify({ session_id: sid }),
      }).catch(() => {})
    }
    await supabase.auth.signOut()
    clearLocalAuthState()
    if (reason) setSessionNotice(reason)
  }

  async function completePasswordSetup(newPassword: string) {
    try {
      await apiFetch('/auth/complete-password-setup', {
        method: 'POST',
        body: JSON.stringify({ password: newPassword }),
      })
      setMustChangePassword(false)
      return { error: null }
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Failed to update password' }
    }
  }

  return (
    <AuthContext.Provider
      value={{
        session,
        user: session?.user ?? null,
        role,
        fullName,
        permissions,
        mustChangePassword,
        accessDenied,
        sessionNotice,
        loading,
        hasPermission,
        signIn,
        signOut,
        completePasswordSetup,
        clearSessionNotice: () => setSessionNotice(null),
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider')
  return ctx
}
