import { useState, type FormEvent } from 'react'
import { Navigate, Outlet } from 'react-router-dom'
import { useAuth } from '@/context/AuthContext'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { toast } from 'sonner'

export function ProtectedRoute() {
  const { session, accessDenied, mustChangePassword, loading, signOut, completePasswordSetup } = useAuth()
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [saving, setSaving] = useState(false)
  const [pwError, setPwError] = useState<string | null>(null)

  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center bg-background text-muted-foreground">
        Loading…
      </div>
    )
  }

  if (!session) {
    return <Navigate to="/login" replace />
  }

  if (accessDenied) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-4 bg-background p-6 text-center">
        <h1 className="text-xl font-semibold">Admin Access Required</h1>
        <p className="max-w-md text-sm text-muted-foreground">{accessDenied}</p>
        <Button variant="outline" onClick={() => signOut()}>
          Sign out
        </Button>
      </div>
    )
  }

  if (mustChangePassword) {
    async function handlePasswordSubmit(e: FormEvent) {
      e.preventDefault()
      setPwError(null)
      if (newPassword.length < 8) {
        setPwError('Password must be at least 8 characters long.')
        return
      }
      if (newPassword !== confirmPassword) {
        setPwError('Passwords do not match.')
        return
      }
      setSaving(true)
      const { error } = await completePasswordSetup(newPassword)
      setSaving(false)
      if (error) {
        setPwError(error)
      } else {
        toast.success('Password updated! Welcome to Saint Roman Admin.')
      }
    }

    return (
      <div className="flex min-h-svh items-center justify-center bg-background p-4">
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle>Set Your New Password</CardTitle>
            <CardDescription>
              For security, please replace your temporary password before entering the admin dashboard.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handlePasswordSubmit} className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="new-pw">New password (min 8 characters)</Label>
                <Input
                  id="new-pw"
                  type="password"
                  required
                  minLength={8}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="confirm-pw">Confirm new password</Label>
                <Input
                  id="confirm-pw"
                  type="password"
                  required
                  minLength={8}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                />
              </div>
              {pwError && <p className="text-sm text-destructive">{pwError}</p>}
              <div className="flex justify-between gap-2 pt-2">
                <Button type="button" variant="outline" onClick={() => signOut()}>
                  Sign out
                </Button>
                <Button type="submit" disabled={saving}>
                  {saving ? 'Updating…' : 'Set password & continue'}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      </div>
    )
  }

  return <Outlet />
}
