import { useCallback, useEffect, useState } from 'react'
import { ApiError, apiFetch } from '@/lib/api'

export function useApiResource<T>(path: string) {
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<number | null>(null)
  const [refreshIndex, setRefreshIndex] = useState(0)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setStatus(null)
    apiFetch(path)
      .then((json) => {
        if (!cancelled) {
          setData(json)
          setError(null)
          setStatus(200)
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Request failed')
          setStatus(err instanceof ApiError ? err.status : null)
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [path, refreshIndex])

  const refetch = useCallback(() => setRefreshIndex((n) => n + 1), [])

  return { data, loading, error, status, refetch }
}
