import { useCallback, useRef, useState, type ReactNode } from 'react'
import styles from './AsyncAction.module.css'

export function ButtonSpinner({
  size,
  className,
}: {
  size?: number
  className?: string
}) {
  return (
    <span
      className={className ? `${styles.spinner} ${className}` : styles.spinner}
      data-btn-spinner="true"
      aria-hidden="true"
      style={size ? { width: size, height: size } : undefined}
    />
  )
}

export function AsyncButtonContent({
  busy,
  busyLabel,
  children,
}: {
  busy: boolean
  busyLabel?: ReactNode
  children: ReactNode
}) {
  if (!busy) return <>{children}</>
  return (
    <span className={styles.busyInline} data-async-busy="true">
      <ButtonSpinner />
      <span>{busyLabel ?? children}</span>
    </span>
  )
}

export interface AsyncRunOptions {
  onError?: (error: unknown) => void
}

export function useAsyncKeySet() {
  const inflightRef = useRef<Set<string>>(new Set())
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set())

  const isPending = useCallback((key: string) => pendingKeys.has(key), [pendingKeys])

  const run = useCallback(
    async <T,>(
      key: string,
      task: () => Promise<T>,
      options?: AsyncRunOptions,
    ): Promise<T | undefined> => {
      if (inflightRef.current.has(key)) return undefined
      inflightRef.current.add(key)
      setPendingKeys(new Set(inflightRef.current))
      try {
        return await task()
      } catch (error) {
        if (options?.onError) {
          options.onError(error)
          return undefined
        }
        throw error
      } finally {
        inflightRef.current.delete(key)
        setPendingKeys(new Set(inflightRef.current))
      }
    },
    [],
  )

  return {
    pendingKeys,
    hasAnyPending: pendingKeys.size > 0,
    isPending,
    run,
  }
}

export function useAsyncFlag() {
  const { isPending, run: runKey } = useAsyncKeySet()
  const busy = isPending('default')
  const run = useCallback(
    <T,>(task: () => Promise<T>, options?: AsyncRunOptions) => runKey('default', task, options),
    [runKey],
  )
  return { busy, run }
}
