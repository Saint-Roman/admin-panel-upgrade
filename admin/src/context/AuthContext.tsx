import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import type { Session, User } from '@supabase/supabase-js'
import { supabase } from '@/lib/supabaseClient'
import { ApiError, apiFetch } from '@/lib/api'

interface AuthContextValue {
  session: Session | null
  user: User | null
  role: string | null
  fullName: string | null
  permissions: string[]
  accessDenied: string | null
  loading: boolean
  hasPermission: (permissionKey: string) => boolean
  signIn: (email: string, password: string) => Promise<{ error: string | null }>
  signOut: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [role, setRole] = useState<string | null>(null)
  const [fullName, setFullName] = useState<string | null>(null)
  const [permissions, setPermissions] = useState<string[]>([])
  const [accessDenied, setAccessDenied] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const loadStaffProfile = useCallback(async (activeSession: Session | null) => {
    if (!activeSession) {
      setRole(null)
      setFullName(null)
      setPermissions([])
      setAccessDenied(null)
      setLoading(false)
      return
    }

    try {
      const res = await apiFetch('/auth/me')
      setRole(res.user?.role ?? null)
      setFullName(res.user?.full_name ?? null)
      setPermissions(Array.isArray(res.user?.permissions) ? res.user.permissions : [])
      setAccessDenied(null)
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setRole(null)
        setPermissions([])
        setAccessDenied(err.message || 'This account does not have staff admin access.')
      } else {
        setRole(null)
        setPermissions([])
        setAccessDenied(null)
      }
    } finally {
      setLoading(false)
    }
  }, [])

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

  const hasPermission = useCallback(
    (permissionKey: string) => {
      if (permissions.includes('*')) return true
      return permissions.includes(permissionKey)
    },
    [permissions]
  )

  async function signIn(email: string, password: string) {
    const { error } = await supabase.auth.signInWithPassword({ email, password })
    if (!error) {
      apiFetch('/auth/log-login', { method: 'POST' }).catch(() => {})
    }
    return { error: error?.message ?? null }
  }

  async function signOut() {
    await supabase.auth.signOut()
    setRole(null)
    setFullName(null)
    setPermissions([])
    setAccessDenied(null)
  }

  return (
    <AuthContext.Provider
      value={{
        session,
        user: session?.user ?? null,
        role,
        fullName,
        permissions,
        accessDenied,
        loading,
        hasPermission,
        signIn,
        signOut,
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
