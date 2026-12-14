import { useState, type FormEvent } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { useAuth } from '@/context/AuthContext'

export function LoginPage() {
  const { session, signIn, sessionNotice, clearSessionNotice } = useAuth()
  const location = useLocation()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  if (session) {
    const redirectTo = (location.state as { from?: string })?.from ?? '/'
    return <Navigate to={redirectTo} replace />
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    clearSessionNotice()
    setSubmitting(true)
    const { error: signInErr } = await signIn(email, password)
    setSubmitting(false)
    if (signInErr) setError(signInErr)
  }

  return (
    <div className="flex min-h-svh items-center justify-center bg-[radial-gradient(ellipse_at_top,_rgba(30,58,138,0.10),_transparent_60%)] bg-background p-4">
      <Card className="w-full max-w-sm border-border bg-card shadow-[0_12px_40px_rgba(15,23,42,0.08)]">
        <CardHeader className="items-center text-center">
          <div className="mb-2 flex h-14 w-14 items-center justify-center rounded-2xl bg-[#0b132b] p-2 shadow-sm ring-1 ring-primary/30">
            <img src="/favicon.png" alt="Saint Roman Logo" className="h-full w-full object-contain" />
          </div>
          <CardTitle className="text-xl font-semibold tracking-[0.14em] text-foreground">SAINT ROMAN</CardTitle>
          <CardDescription>Sign in with your employee admin account</CardDescription>
        </CardHeader>
        <CardContent>
          {sessionNotice && (
            <div className="mb-4 rounded-lg border border-amber-600/30 bg-amber-50 p-3 text-xs text-amber-900">
              {sessionNotice}
            </div>
          )}
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor="email">Work Email</Label>
              <Input
                id="email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="password">Password</Label>
              <Input
                id="password"
                type="password"
                required
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            {error && <p className="text-sm text-destructive">{error}</p>}
            <Button type="submit" disabled={submitting} className="mt-2">
              {submitting ? 'Signing in…' : 'Sign in'}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
