import { useMemo, useState, type FormEvent } from 'react'
import {
  Activity, Building2, KeyRound, Plus, RefreshCw, Search, ShieldCheck,
  UserCheck, UserX, Users, LogOut, Clock, History
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Textarea } from '@/components/ui/textarea'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useApiResource } from '@/hooks/useSupabase'
import { apiFetch } from '@/lib/api'
import { toast } from 'sonner'

const ROLES = [
  'super_admin',
  'admin',
  'manager',
  'catalogue',
  'warehouse',
  'marketing',
  'finance',
  'support',
  'analyst',
  'vendor',
] as const
type Role = (typeof ROLES)[number]

const EMPLOYMENT_STATUSES = ['active', 'on_leave', 'suspended', 'terminated'] as const
type EmploymentStatus = (typeof EMPLOYMENT_STATUSES)[number]

interface PermissionItem {
  key: string
  label: string
  group: string
}

interface Team {
  id: string
  name: string
  description: string | null
  is_active: boolean
  employee_count: number
  active_employee_count: number
  members: { id: string; full_name: string | null; employee_id: string | null; designation: string | null; role: string }[]
}

interface Employee {
  id: string
  email: string | null
  full_name: string | null
  personal_email: string | null
  phone: string | null
  address: string | null
  employee_id: string | null
  username: string | null
  team_id: string | null
  team_name: string | null
  designation: string | null
  date_of_joining: string | null
  employment_status: EmploymentStatus
  role: Role
  is_active: boolean
  is_online: boolean
  must_change_password?: boolean
  custom_permissions: string[] | null
  effective_permissions: string[]
  last_login_at: string | null
  last_activity_at: string | null
}

interface Overview {
  total_teams: number
  active_teams: number
  total_employees: number
  active_employees: number
  inactive_employees: number
  online_employees: number
}

interface EmployeeSession {
  id: string
  profile_id: string | null
  employee_id: string | null
  employee_name: string | null
  actor_email: string | null
  team_id: string | null
  team?: { id: string; name: string } | null
  status: 'active' | 'logged_out' | 'expired' | 'revoked' | 'failed'
  login_at: string
  last_activity_at: string
  logout_at: string | null
  expires_at: string
  duration_seconds: number | null
  ip_address: string | null
  user_agent: string | null
  failure_reason: string | null
}

interface AuditLog {
  id: string
  actor_email: string | null
  action: string
  entity_type: string
  entity_id: string | null
  details: Record<string, unknown> | null
  created_at: string
}

const PRESET_TEAMS = [
  'Product Team',
  'Marketing Team',
  'Order Management Team',
  'Customer Support Team',
  'Inventory Team',
  'Finance Team',
  'IT / Technical Team',
  'Operations Team',
]

function formatDuration(sec: number | null) {
  if (sec == null) return '—'
  if (sec < 60) return `${sec}s`
  const mins = Math.floor(sec / 60)
  if (mins < 60) return `${mins}m`
  const hrs = Math.floor(mins / 60)
  return `${hrs}h ${mins % 60}m`
}

function StatTile({ label, value, icon: Icon, accent }: { label: string; value: number; icon: typeof Users; accent?: string }) {
  return (
    <Card className="border-border shadow-[0_1px_3px_rgba(28,25,23,0.04)]">
      <CardContent className="flex items-center justify-between p-4">
        <div>
          <p className="text-xs font-medium text-muted-foreground">{label}</p>
          <p className={`mt-1 text-2xl font-bold ${accent ?? 'text-foreground'}`}>{value}</p>
        </div>
        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary/10 text-primary">
          <Icon className="h-5 w-5" />
        </div>
      </CardContent>
    </Card>
  )
}

export function TeamPage() {
  const [tab, setTab] = useState<'employees' | 'teams' | 'monitoring' | 'audit'>('employees')

  // Filters for Employees
  const [empSearch, setEmpSearch] = useState('')
  const [empTeamFilter, setEmpTeamFilter] = useState('all')
  const [empStatusFilter, setEmpStatusFilter] = useState('all')

  // Filters for Login Monitoring
  const [sessSearch, setSessSearch] = useState('')
  const [sessTeamFilter, setSessTeamFilter] = useState('all')
  const [sessStatusFilter, setSessStatusFilter] = useState('all')
  const [sessFrom, setSessFrom] = useState('')
  const [sessTo, setSessTo] = useState('')
  const [sessProfileId, setSessProfileId] = useState<string>('')

  const empQuery = useMemo(() => {
    const p = new URLSearchParams()
    if (empSearch.trim()) p.set('search', empSearch.trim())
    if (empTeamFilter !== 'all') p.set('team_id', empTeamFilter)
    if (empStatusFilter !== 'all') p.set('status', empStatusFilter)
    const qs = p.toString()
    return qs ? `/team?${qs}` : '/team'
  }, [empSearch, empTeamFilter, empStatusFilter])

  const sessQuery = useMemo(() => {
    const p = new URLSearchParams()
    if (sessSearch.trim()) p.set('search', sessSearch.trim())
    if (sessTeamFilter !== 'all') p.set('team_id', sessTeamFilter)
    if (sessStatusFilter !== 'all') p.set('status', sessStatusFilter)
    if (sessFrom) p.set('from', sessFrom)
    if (sessTo) p.set('to', sessTo)
    if (sessProfileId) p.set('profile_id', sessProfileId)
    const qs = p.toString()
    return qs ? `/team/sessions?${qs}` : '/team/sessions'
  }, [sessSearch, sessTeamFilter, sessStatusFilter, sessFrom, sessTo, sessProfileId])

  const { data: overview, refetch: refetchOverview } = useApiResource<Overview>('/team/overview')
  const { data: teamData, loading, error, status, refetch: refetchMembers } = useApiResource<{
    members: Employee[]
    permission_catalog: PermissionItem[]
    role_permissions: Record<string, string[]>
  }>(empQuery)
  const { data: teamsData, refetch: refetchTeams } = useApiResource<{ teams: Team[] }>('/team/teams')
  const { data: sessionsData, loading: sessLoading, refetch: refetchSessions } = useApiResource<{
    sessions: EmployeeSession[]
    active_sessions: EmployeeSession[]
    active_count: number
  }>(sessQuery)
  const { data: auditData, loading: auditLoading, refetch: refetchAudit } = useApiResource<{ logs: AuditLog[] }>('/audit')

  // Employee modal state
  const [empModalOpen, setEmpModalOpen] = useState(false)
  const [editingEmp, setEditingEmp] = useState<Employee | null>(null)
  const [fullName, setFullName] = useState('')
  const [personalEmail, setPersonalEmail] = useState('')
  const [phone, setPhone] = useState('')
  const [address, setAddress] = useState('')
  const [employeeId, setEmployeeId] = useState('')
  const [teamId, setTeamId] = useState('')
  const [designation, setDesignation] = useState('')
  const [dateOfJoining, setDateOfJoining] = useState('')
  const [employmentStatus, setEmploymentStatus] = useState<EmploymentStatus>('active')
  const [loginEmail, setLoginEmail] = useState('')
  const [username, setUsername] = useState('')
  const [role, setRole] = useState<Role>('manager')
  const [useCustomPerms, setUseCustomPerms] = useState(false)
  const [customPerms, setCustomPerms] = useState<string[]>([])
  const [savingEmp, setSavingEmp] = useState(false)
  const [createdCreds, setCreatedCreds] = useState<{ email: string; tempPassword: string; emailSent: boolean } | null>(null)

  // Team modal state
  const [teamModalOpen, setTeamModalOpen] = useState(false)
  const [editingTeam, setEditingTeam] = useState<Team | null>(null)
  const [teamName, setTeamName] = useState('')
  const [teamDesc, setTeamDesc] = useState('')
  const [savingTeam, setSavingTeam] = useState(false)

  // Reset password result dialog
  const [resetResult, setResetResult] = useState<{ name: string; tempPassword: string; emailSent: boolean } | null>(null)

  function refreshAll() {
    refetchOverview()
    refetchMembers()
    refetchTeams()
    refetchSessions()
    refetchAudit()
  }

  function openAddEmployee() {
    setEditingEmp(null)
    setCreatedCreds(null)
    setFullName('')
    setPersonalEmail('')
    setPhone('')
    setAddress('')
    setEmployeeId('')
    setTeamId('')
    setDesignation('')
    setDateOfJoining('')
    setEmploymentStatus('active')
    setLoginEmail('')
    setUsername('')
    setRole('manager')
    setUseCustomPerms(false)
    setCustomPerms(teamData?.role_permissions?.manager ?? [])
    setEmpModalOpen(true)
  }

  function openEditEmployee(emp: Employee) {
    setEditingEmp(emp)
    setCreatedCreds(null)
    setFullName(emp.full_name ?? '')
    setPersonalEmail(emp.personal_email ?? '')
    setPhone(emp.phone ?? '')
    setAddress(emp.address ?? '')
    setEmployeeId(emp.employee_id ?? '')
    setTeamId(emp.team_id ?? '')
    setDesignation(emp.designation ?? '')
    setDateOfJoining(emp.date_of_joining ? emp.date_of_joining.slice(0, 10) : '')
    setEmploymentStatus(emp.employment_status || 'active')
    setLoginEmail(emp.email ?? '')
    setUsername(emp.username ?? '')
    setRole(emp.role)
    const hasCustom = Array.isArray(emp.custom_permissions) && emp.custom_permissions.length > 0
    setUseCustomPerms(hasCustom)
    setCustomPerms(hasCustom ? emp.custom_permissions! : teamData?.role_permissions?.[emp.role] ?? [])
    setEmpModalOpen(true)
  }

  function togglePerm(key: string) {
    setCustomPerms((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]))
  }

  async function handleSaveEmployee(e: FormEvent) {
    e.preventDefault()
    setSavingEmp(true)
    try {
      const payload = {
        full_name: fullName,
        personal_email: personalEmail || null,
        phone: phone || null,
        address: address || null,
        employee_id: employeeId,
        username: username || null,
        team_id: teamId || null,
        designation: designation || null,
        date_of_joining: dateOfJoining || null,
        employment_status: employmentStatus,
        role,
        custom_permissions: useCustomPerms && role !== 'admin' && role !== 'super_admin' ? customPerms : null,
      }

      if (editingEmp) {
        await apiFetch(`/team/${editingEmp.id}`, { method: 'PUT', body: JSON.stringify(payload) })
        toast.success('Employee updated')
        setEmpModalOpen(false)
      } else {
        const res = await apiFetch('/team', {
          method: 'POST',
          body: JSON.stringify({ ...payload, email: loginEmail }),
        })
        setCreatedCreds({
          email: loginEmail,
          tempPassword: res.temp_password,
          emailSent: Boolean(res.invite_email_sent),
        })
        toast.success('Employee account created')
      }
      refreshAll()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save employee')
    } finally {
      setSavingEmp(false)
    }
  }

  async function handleToggleActive(emp: Employee) {
    const nextActive = !emp.is_active
    const reason = window.prompt(
      nextActive
        ? `Reactivate ${emp.full_name || emp.email}? Enter reason:`
        : `Deactivate ${emp.full_name || emp.email}? This will block login and revoke active sessions. Enter reason:`,
      nextActive ? 'Reinstated by Super Admin' : 'Account deactivated by Super Admin'
    )
    if (!reason) return
    try {
      await apiFetch(`/team/${emp.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          is_active: nextActive,
          employment_status: nextActive ? 'active' : 'terminated',
          reason,
        }),
      })
      toast.success(nextActive ? 'Employee reactivated' : 'Employee deactivated & sessions revoked')
      refreshAll()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update employee status')
    }
  }

  async function handleResetPassword(emp: Employee) {
    if (!window.confirm(`Reset password for ${emp.full_name || emp.email}? Their active sessions will be revoked.`)) return
    try {
      const res = await apiFetch(`/team/${emp.id}/reset-password`, { method: 'POST' })
      setResetResult({
        name: emp.full_name || emp.email || 'Employee',
        tempPassword: res.temp_password,
        emailSent: Boolean(res.email_sent),
      })
      toast.success('Password reset initiated')
      refreshAll()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to reset password')
    }
  }

  async function handleRevokeSessions(empId: string, label: string) {
    if (!window.confirm(`Revoke all active sessions for ${label}?`)) return
    try {
      await apiFetch(`/team/${empId}/revoke-sessions`, { method: 'POST', body: JSON.stringify({}) })
      toast.success('Active sessions revoked')
      refreshAll()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to revoke sessions')
    }
  }

  function openAddTeam(presetName = '') {
    setEditingTeam(null)
    setTeamName(presetName)
    setTeamDesc('')
    setTeamModalOpen(true)
  }

  function openEditTeam(t: Team) {
    setEditingTeam(t)
    setTeamName(t.name)
    setTeamDesc(t.description ?? '')
    setTeamModalOpen(true)
  }

  async function handleSaveTeam(e: FormEvent) {
    e.preventDefault()
    setSavingTeam(true)
    try {
      const body = { name: teamName, description: teamDesc || null }
      if (editingTeam) {
        await apiFetch(`/team/teams/${editingTeam.id}`, { method: 'PUT', body: JSON.stringify(body) })
        toast.success('Team updated')
      } else {
        await apiFetch('/team/teams', { method: 'POST', body: JSON.stringify(body) })
        toast.success('Team created')
      }
      setTeamModalOpen(false)
      refreshAll()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save team')
    } finally {
      setSavingTeam(false)
    }
  }

  async function handleDeleteTeam(t: Team) {
    if (!window.confirm(`Delete team "${t.name}"?`)) return
    try {
      await apiFetch(`/team/teams/${t.id}`, { method: 'DELETE' })
      toast.success('Team deleted')
      refreshAll()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete team')
    }
  }

  function viewEmployeeHistory(emp: Employee) {
    setSessProfileId(emp.id)
    setSessSearch(emp.full_name || emp.email || '')
    setTab('monitoring')
  }

  if (!loading && error && status === 403) {
    return (
      <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-6 text-sm text-destructive">
        Permission denied — only Super Admin / Admin roles can manage teams, employee accounts, or login monitoring.
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-6">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Team, Employees & Access Monitoring</h1>
          <p className="text-sm text-muted-foreground">
            Manage departments, employee accounts, custom RBAC permissions, 1-hour inactivity sessions, and audit history.
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={refreshAll}>
            <RefreshCw className="mr-1.5 h-4 w-4" />
            Refresh
          </Button>
          <Button variant="outline" size="sm" onClick={() => openAddTeam()}>
            <Building2 className="mr-1.5 h-4 w-4" />
            New Team
          </Button>
          <Button size="sm" onClick={openAddEmployee}>
            <Plus className="mr-1.5 h-4 w-4" />
            Add Employee
          </Button>
        </div>
      </div>

      {/* Overview KPI Strip */}
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
        <StatTile label="Total Teams" value={overview?.total_teams ?? 0} icon={Building2} />
        <StatTile label="Total Employees" value={overview?.total_employees ?? 0} icon={Users} />
        <StatTile label="Active Employees" value={overview?.active_employees ?? 0} icon={UserCheck} accent="text-emerald-400" />
        <StatTile label="Inactive Employees" value={overview?.inactive_employees ?? 0} icon={UserX} accent="text-amber-400" />
        <StatTile label="Currently Online" value={overview?.online_employees ?? 0} icon={Activity} accent="text-primary" />
      </div>

      {/* Tab Navigation */}
      <div className="flex flex-wrap gap-2 border-b border-border pb-3">
        {[
          { id: 'employees', label: 'Employee Directory', icon: Users },
          { id: 'teams', label: 'Teams & Departments', icon: Building2 },
          { id: 'monitoring', label: 'Login Monitoring', icon: Clock },
          { id: 'audit', label: 'Audit History', icon: History },
        ].map(({ id, label, icon: Icon }) => (
          <Button
            key={id}
            size="sm"
            variant={tab === id ? 'default' : 'ghost'}
            onClick={() => setTab(id as typeof tab)}
            className="gap-2 rounded-xl"
          >
            <Icon className="h-4 w-4" />
            {label}
          </Button>
        ))}
      </div>

      {!loading && error && status !== 403 && (
        <div className="flex items-center justify-between rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive">
          <span>Couldn&apos;t load employee directory: {error}</span>
          <Button variant="outline" size="sm" onClick={refreshAll}>
            Retry
          </Button>
        </div>
      )}

      {/* ─── TAB 1: EMPLOYEE DIRECTORY ─── */}
      {tab === 'employees' && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-[220px] flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={empSearch}
                onChange={(e) => setEmpSearch(e.target.value)}
                placeholder="Search by name, Employee ID, designation, email…"
                className="pl-9"
              />
            </div>
            <Select value={empTeamFilter} onValueChange={(v) => setEmpTeamFilter(v ?? 'all')}>
              <SelectTrigger className="w-48">
                <SelectValue placeholder="All teams" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All teams</SelectItem>
                {(teamsData?.teams ?? []).map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    {t.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={empStatusFilter} onValueChange={(v) => setEmpStatusFilter(v ?? 'all')}>
              <SelectTrigger className="w-36">
                <SelectValue placeholder="All status" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All status</SelectItem>
                <SelectItem value="active">Active</SelectItem>
                <SelectItem value="inactive">Inactive</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {loading ? (
            <p className="text-sm text-muted-foreground">Loading employees…</p>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Employee</TableHead>
                    <TableHead>Team & Designation</TableHead>
                    <TableHead>Role & Access</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Last Login</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(teamData?.members ?? []).map((emp) => (
                    <TableRow key={emp.id}>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                              emp.is_online ? 'bg-emerald-400 shadow-[0_0_8px_#34d399]' : 'bg-muted-foreground/30'
                            }`}
                            title={emp.is_online ? 'Online' : 'Offline'}
                          />
                          <div>
                            <div className="font-medium">{emp.full_name || 'Unnamed Staff'}</div>
                            <div className="text-xs text-muted-foreground">
                              {emp.employee_id ? `${emp.employee_id} · ` : ''}
                              {emp.email ?? '—'}
                            </div>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="text-sm">{emp.team_name || 'Unassigned'}</div>
                        <div className="text-xs text-muted-foreground">{emp.designation || '—'}</div>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1">
                          <Badge variant="outline" className="capitalize">
                            {emp.role.replace('_', ' ')}
                          </Badge>
                          {emp.custom_permissions && emp.custom_permissions.length > 0 && (
                            <Badge variant="secondary" className="text-[10px]">
                              Custom ({emp.custom_permissions.length})
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge variant={emp.is_active ? 'default' : 'destructive'}>
                          {emp.is_active ? 'Active' : 'Deactivated'}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {emp.last_login_at ? new Date(emp.last_login_at).toLocaleString('en-IN') : 'Never'}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex flex-wrap justify-end gap-1">
                          <Button size="sm" variant="ghost" onClick={() => openEditEmployee(emp)}>
                            Edit
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => viewEmployeeHistory(emp)} title="Login history">
                            History
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => handleResetPassword(emp)} title="Reset password">
                            <KeyRound className="h-3.5 w-3.5" />
                          </Button>
                          {emp.is_online && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => handleRevokeSessions(emp.id, emp.full_name || emp.email || 'employee')}
                              title="Revoke active sessions"
                            >
                              <LogOut className="h-3.5 w-3.5 text-amber-400" />
                            </Button>
                          )}
                          <Button size="sm" variant="ghost" onClick={() => handleToggleActive(emp)}>
                            {emp.is_active ? 'Deactivate' : 'Activate'}
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                  {(teamData?.members ?? []).length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">
                        No employees match the current filters.
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      )}

      {/* ─── TAB 2: TEAMS & DEPARTMENTS ─── */}
      {tab === 'teams' && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">Quick-create department:</span>
            {PRESET_TEAMS.filter((n) => !(teamsData?.teams ?? []).some((t) => t.name.toLowerCase() === n.toLowerCase())).map(
              (preset) => (
                <Button key={preset} size="sm" variant="outline" className="h-7 text-xs" onClick={() => openAddTeam(preset)}>
                  + {preset}
                </Button>
              )
            )}
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            {(teamsData?.teams ?? []).map((t) => (
              <Card key={t.id} className="border-border shadow-[0_1px_3px_rgba(28,25,23,0.04)]">
                <CardHeader className="pb-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <CardTitle className="text-base">{t.name}</CardTitle>
                      <p className="mt-1 text-xs text-muted-foreground">{t.description || 'No description provided.'}</p>
                    </div>
                    <Badge variant={t.is_active ? 'default' : 'secondary'}>
                      {t.employee_count} {t.employee_count === 1 ? 'member' : 'members'}
                    </Badge>
                  </div>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                  {t.members.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {t.members.slice(0, 6).map((m) => (
                        <Badge key={m.id} variant="outline" className="text-[11px]">
                          {m.full_name || m.employee_id || 'Staff'}
                        </Badge>
                      ))}
                      {t.members.length > 6 && (
                        <Badge variant="outline" className="text-[11px]">
                          +{t.members.length - 6} more
                        </Badge>
                      )}
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">No employees assigned yet.</p>
                  )}
                  <div className="flex justify-end gap-2 border-t border-border pt-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setEmpTeamFilter(t.id)
                        setTab('employees')
                      }}
                    >
                      View members
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => openEditTeam(t)}>
                      Edit
                    </Button>
                    <Button size="sm" variant="ghost" className="text-destructive" onClick={() => handleDeleteTeam(t)}>
                      Delete
                    </Button>
                  </div>
                </CardContent>
              </Card>
            ))}
            {(teamsData?.teams ?? []).length === 0 && (
              <Card className="col-span-full border-dashed p-8 text-center text-sm text-muted-foreground">
                No teams created yet. Click <strong>New Team</strong> or use a quick-create preset above.
              </Card>
            )}
          </div>
        </div>
      )}

      {/* ─── TAB 3: LOGIN & SESSION MONITORING ─── */}
      {tab === 'monitoring' && (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-[200px] flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={sessSearch}
                onChange={(e) => {
                  setSessSearch(e.target.value)
                  setSessProfileId('')
                }}
                placeholder="Search employee name, ID, email…"
                className="pl-9"
              />
            </div>
            <Select value={sessTeamFilter} onValueChange={(v) => setSessTeamFilter(v ?? 'all')}>
              <SelectTrigger className="w-44">
                <SelectValue placeholder="All teams" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All teams</SelectItem>
                {(teamsData?.teams ?? []).map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    {t.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={sessStatusFilter} onValueChange={(v) => setSessStatusFilter(v ?? 'all')}>
              <SelectTrigger className="w-36">
                <SelectValue placeholder="All statuses" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All statuses</SelectItem>
                <SelectItem value="active">Active (Online)</SelectItem>
                <SelectItem value="logged_out">Logged out</SelectItem>
                <SelectItem value="expired">Expired (1h)</SelectItem>
                <SelectItem value="revoked">Revoked</SelectItem>
                <SelectItem value="failed">Failed login</SelectItem>
              </SelectContent>
            </Select>
            <Input type="date" value={sessFrom} onChange={(e) => setSessFrom(e.target.value)} className="w-36" />
            <Input type="date" value={sessTo} onChange={(e) => setSessTo(e.target.value)} className="w-36" />
            {(sessProfileId || sessSearch || sessFrom || sessTo) && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setSessProfileId('')
                  setSessSearch('')
                  setSessTeamFilter('all')
                  setSessStatusFilter('all')
                  setSessFrom('')
                  setSessTo('')
                }}
              >
                Clear
              </Button>
            )}
          </div>

          {sessLoading ? (
            <p className="text-sm text-muted-foreground">Loading login & session history…</p>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Employee</TableHead>
                    <TableHead>Team</TableHead>
                    <TableHead>Login Date & Time</TableHead>
                    <TableHead>Last Activity</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Duration</TableHead>
                    <TableHead>IP / Device</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(sessionsData?.sessions ?? []).map((s) => (
                    <TableRow key={s.id}>
                      <TableCell>
                        <div className="font-medium">{s.employee_name || s.actor_email || 'Unknown'}</div>
                        <div className="text-xs text-muted-foreground">
                          {s.employee_id ? `${s.employee_id} · ` : ''}
                          {s.actor_email || '—'}
                        </div>
                      </TableCell>
                      <TableCell className="text-sm text-muted-foreground">{s.team?.name || '—'}</TableCell>
                      <TableCell className="whitespace-nowrap text-xs">
                        {new Date(s.login_at).toLocaleString('en-IN')}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                        {new Date(s.last_activity_at).toLocaleTimeString('en-IN')}
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            s.status === 'active'
                              ? 'default'
                              : s.status === 'failed' || s.status === 'revoked'
                              ? 'destructive'
                              : 'secondary'
                          }
                        >
                          {s.status === 'active' ? 'Online' : s.status.replace('_', ' ')}
                        </Badge>
                        {s.failure_reason && (
                          <div className="mt-0.5 text-[11px] text-destructive">{s.failure_reason}</div>
                        )}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {formatDuration(s.duration_seconds)}
                      </TableCell>
                      <TableCell className="max-w-[180px] truncate text-xs text-muted-foreground" title={s.user_agent || ''}>
                        {s.ip_address || '—'}
                      </TableCell>
                      <TableCell className="text-right">
                        {s.status === 'active' && s.profile_id && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-destructive"
                            onClick={() => handleRevokeSessions(s.profile_id!, s.employee_name || s.actor_email || 'user')}
                          >
                            Revoke
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                  {(sessionsData?.sessions ?? []).length === 0 && (
                    <TableRow>
                      <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">
                        No login sessions recorded for this filter yet.
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      )}

      {/* ─── TAB 4: AUDIT HISTORY ─── */}
      {tab === 'audit' && (
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          {auditLoading ? (
            <p className="p-4 text-sm text-muted-foreground">Loading audit history…</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>When</TableHead>
                  <TableHead>Actor</TableHead>
                  <TableHead>Action</TableHead>
                  <TableHead>Entity</TableHead>
                  <TableHead>Details / Before → After</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(auditData?.logs ?? [])
                  .filter((l) => ['auth', 'profile', 'team'].includes(l.entity_type))
                  .map((log) => (
                    <TableRow key={log.id}>
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                        {new Date(log.created_at).toLocaleString('en-IN')}
                      </TableCell>
                      <TableCell className="text-sm">{log.actor_email ?? '—'}</TableCell>
                      <TableCell>
                        <Badge variant="outline">{log.action.replace(/_/g, ' ')}</Badge>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {log.entity_type} {log.entity_id ? `#${log.entity_id.slice(0, 8)}` : ''}
                      </TableCell>
                      <TableCell
                        className="max-w-md truncate font-mono text-xs text-muted-foreground"
                        title={log.details ? JSON.stringify(log.details) : ''}
                      >
                        {log.details ? JSON.stringify(log.details) : '—'}
                      </TableCell>
                    </TableRow>
                  ))}
              </TableBody>
            </Table>
          )}
        </div>
      )}

      {/* ─── ADD / EDIT EMPLOYEE MODAL ─── */}
      <Dialog open={empModalOpen} onOpenChange={(o) => { setEmpModalOpen(o); if (!o) setCreatedCreds(null) }}>
        <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editingEmp ? `Edit Employee — ${editingEmp.full_name || editingEmp.email}` : 'Add Employee & Create Login Account'}</DialogTitle>
          </DialogHeader>

          {createdCreds ? (
            <div className="flex flex-col gap-4 py-2 text-sm">
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4">
                <p className="font-semibold text-emerald-700">Employee account created securely</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {createdCreds.emailSent
                    ? 'An onboarding email was sent. Share this one-time temporary password securely — the employee will be required to set their own password on first login.'
                    : 'Share this one-time temporary password securely with the employee — it will never be shown again, and they will be required to set their own password on first login.'}
                </p>
              </div>
              <div className="rounded-lg bg-muted p-3 font-mono text-xs">
                <div>Login Email: {createdCreds.email}</div>
                <div className="mt-1">Temporary Password: {createdCreds.tempPassword}</div>
              </div>
              <Button onClick={() => setEmpModalOpen(false)}>Done</Button>
            </div>
          ) : (
            <form onSubmit={handleSaveEmployee} className="flex flex-col gap-5">
              {/* Section 1: Personal Information */}
              <div className="flex flex-col gap-3 rounded-xl border border-border p-4">
                <p className="text-xs font-semibold tracking-wider text-primary uppercase">1. Personal Information</p>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <Label>Full name *</Label>
                    <Input value={fullName} onChange={(e) => setFullName(e.target.value)} required />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label>Personal email</Label>
                    <Input type="email" value={personalEmail} onChange={(e) => setPersonalEmail(e.target.value)} />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label>Phone (+91 / 10 digits)</Label>
                    <Input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+919876543210" />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label>Address</Label>
                    <Input value={address} onChange={(e) => setAddress(e.target.value)} />
                  </div>
                </div>
              </div>

              {/* Section 2: Employment Information */}
              <div className="flex flex-col gap-3 rounded-xl border border-border p-4">
                <p className="text-xs font-semibold tracking-wider text-primary uppercase">2. Employment Information</p>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <Label>Employee ID (unique) *</Label>
                    <Input value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} placeholder="EMP-001" required />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label>Team / Department</Label>
                    <Select value={teamId || 'none'} onValueChange={(v) => setTeamId(v === 'none' || !v ? '' : v)}>
                      <SelectTrigger>
                        <SelectValue placeholder="Select team" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">Unassigned</SelectItem>
                        {(teamsData?.teams ?? []).map((t) => (
                          <SelectItem key={t.id} value={t.id}>
                            {t.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label>Designation</Label>
                    <Input value={designation} onChange={(e) => setDesignation(e.target.value)} placeholder="e.g. Product Manager" />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label>Date of joining</Label>
                    <Input type="date" value={dateOfJoining} onChange={(e) => setDateOfJoining(e.target.value)} />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label>Employment status</Label>
                    <Select value={employmentStatus} onValueChange={(v) => v && setEmploymentStatus(v as EmploymentStatus)}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {EMPLOYMENT_STATUSES.map((st) => (
                          <SelectItem key={st} value={st}>
                            {st.replace('_', ' ')}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </div>

              {/* Section 3: Login & Permissions */}
              <div className="flex flex-col gap-3 rounded-xl border border-border p-4">
                <p className="flex items-center gap-1.5 text-xs font-semibold tracking-wider text-primary uppercase">
                  <ShieldCheck className="h-3.5 w-3.5" /> 3. Login & Role Permissions
                </p>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="flex flex-col gap-1.5">
                    <Label>Login email *</Label>
                    <Input
                      type="email"
                      value={loginEmail}
                      onChange={(e) => setLoginEmail(e.target.value)}
                      required
                      disabled={Boolean(editingEmp)}
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label>Username (unique)</Label>
                    <Input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="auto from email" />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label>Role *</Label>
                    <Select
                      value={role}
                      onValueChange={(v) => {
                        if (!v) return
                        const nextRole = v as Role
                        setRole(nextRole)
                        if (!useCustomPerms) {
                          setCustomPerms(teamData?.role_permissions?.[nextRole] ?? [])
                        }
                      }}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {ROLES.map((r) => (
                          <SelectItem key={r} value={r}>
                            {r.replace('_', ' ')}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {role !== 'admin' && role !== 'super_admin' && (
                  <div className="mt-2 flex flex-col gap-2">
                    <label className="flex items-center gap-2 text-xs">
                      <Checkbox checked={useCustomPerms} onCheckedChange={(v) => setUseCustomPerms(Boolean(v))} />
                      <span>Customize individual permissions (overrides default role permissions)</span>
                    </label>
                    {useCustomPerms && (
                      <div className="grid max-h-48 grid-cols-2 gap-1.5 overflow-y-auto rounded-lg border border-border bg-muted/30 p-3 text-xs">
                        {(teamData?.permission_catalog ?? []).map((perm) => (
                          <label key={perm.key} className="flex items-center gap-2">
                            <Checkbox
                              checked={customPerms.includes(perm.key)}
                              onCheckedChange={() => togglePerm(perm.key)}
                            />
                            <span className="truncate" title={perm.key}>
                              {perm.label}
                            </span>
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <DialogFooter>
                <Button type="submit" disabled={savingEmp}>
                  {savingEmp ? 'Saving…' : editingEmp ? 'Save changes' : 'Create employee account'}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* ─── ADD / EDIT TEAM MODAL ─── */}
      <Dialog open={teamModalOpen} onOpenChange={setTeamModalOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editingTeam ? 'Edit Team' : 'Create New Team'}</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSaveTeam} className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label>Team name *</Label>
              <Input value={teamName} onChange={(e) => setTeamName(e.target.value)} required placeholder="e.g. Product Team" />
            </div>
            <div className="flex flex-col gap-2">
              <Label>Description</Label>
              <Textarea value={teamDesc} onChange={(e) => setTeamDesc(e.target.value)} rows={3} />
            </div>
            <DialogFooter>
              <Button type="submit" disabled={savingTeam}>
                {savingTeam ? 'Saving…' : editingTeam ? 'Save changes' : 'Create team'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* ─── PASSWORD RESET RESULT MODAL ─── */}
      <Dialog open={Boolean(resetResult)} onOpenChange={(o) => !o && setResetResult(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Password Reset — {resetResult?.name}</DialogTitle>
          </DialogHeader>
          {resetResult && (
            <div className="flex flex-col gap-3 text-sm">
              <p className="text-muted-foreground">
                Active sessions have been revoked. Share this temporary password securely — the employee will be forced to set a new password on their next login.
              </p>
              <code className="rounded-lg bg-muted p-3 text-xs">{resetResult.tempPassword}</code>
              <Button onClick={() => setResetResult(null)}>Done</Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
