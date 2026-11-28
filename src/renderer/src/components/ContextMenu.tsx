import { useEffect, useRef, useState } from 'react'

export type ContextMenuItem =
  | { separator: true }
  | { label: string; danger?: boolean; disabled?: boolean; onClick: () => void }
  | { label: string; disabled?: boolean; submenu: ContextMenuItem[] }

interface Props {
  x: number
  y: number
  items: ContextMenuItem[]
  onClose: () => void
}

/** A small positioned right-click menu with a click-away backdrop. */
export function ContextMenu({ x, y, items, onClose }: Props): JSX.Element {
  const menuRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ top: y, left: x })

  useEffect(() => {
    const el = menuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    let top = y
    let left = x
    if (top + rect.height > vh - 8) top = Math.max(8, vh - rect.height - 8)
    if (left + rect.width > vw - 8) left = Math.max(8, vw - rect.width - 8)
    setPos({ top, left })
  }, [x, y, items])

  return (
    <>
      <div
        className="ctx-backdrop"
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault()
          onClose()
        }}
      />
      <div ref={menuRef} className="ctx-menu" style={{ top: pos.top, left: pos.left }}>
        {items.map((item, i) =>
          'separator' in item ? (
            <div key={i} className="ctx-sep" />
          ) : 'submenu' in item ? (
            <SubMenu key={i} item={item} onClose={onClose} />
          ) : (
            <div
              key={i}
              className={`ctx-item ${item.danger ? 'danger' : ''} ${item.disabled ? 'disabled' : ''}`}
              onClick={() => {
                if (item.disabled) return
                item.onClick()
                onClose()
              }}
            >
              {item.label}
            </div>
          )
        )}
      </div>
    </>
  )
}

function SubMenu({ item, onClose }: { item: { label: string; disabled?: boolean; submenu: ContextMenuItem[] }; onClose: () => void }): JSX.Element {
  const [open, setOpen] = useState(false)
  const [flip, setFlip] = useState(false)
  const [shiftUp, setShiftUp] = useState(0)
  const rowRef = useRef<HTMLDivElement>(null)
  const subRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open || !rowRef.current || !subRef.current) return
    const row = rowRef.current.getBoundingClientRect()
    const sub = subRef.current.getBoundingClientRect()
    setFlip(row.right + sub.width > window.innerWidth - 8)
    setShiftUp(Math.max(0, row.top + sub.height - (window.innerHeight - 8)))
  }, [open])

  return (
    <div
      ref={rowRef}
      className={`ctx-item ctx-has-sub ${item.disabled ? 'disabled' : ''}`}
      onMouseEnter={() => !item.disabled && setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      {item.label}
      <span className="ctx-chevron">▸</span>
      {open && (
        <div
          ref={subRef}
          className={`ctx-menu ctx-sub ${flip ? 'flip' : ''}`}
          style={{ top: -5 - shiftUp }}
        >
          {item.submenu.map((sub, j) =>
            'separator' in sub ? (
              <div key={j} className="ctx-sep" />
            ) : 'submenu' in sub ? null : (
              <div
                key={j}
                className={`ctx-item ${sub.danger ? 'danger' : ''} ${sub.disabled ? 'disabled' : ''}`}
                onClick={(e) => {
                  e.stopPropagation()
                  if (sub.disabled) return
                  sub.onClick()
                  onClose()
                }}
              >
                {sub.label}
              </div>
            )
          )}
        </div>
      )}
    </div>
  )
}
