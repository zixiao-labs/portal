import { BookOpen, Person } from '@gravity-ui/icons'
import { Link } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import logo from '../../assets/zixiao-logo-2.svg?url'
import {
  applyAppearance,
  colorSchemeQuery,
  defaults,
  storageKey,
  storedAppearance,
  type Appearance,
} from './appearance'
import { AppearancePanel } from './appearance-panel'

export function Footer() {
  const [preference, setPreference] = useState<Appearance>()
  const appearance = preference ?? defaults
  useEffect(() => setPreference(storedAppearance()), [])
  useEffect(() => {
    if (!preference) return // The head script already set the theme before hydration.
    const media = matchMedia(colorSchemeQuery)
    const sync = () => applyAppearance(preference, media.matches)
    sync()
    if (preference.mode !== 'system') return
    media.addEventListener('change', sync)
    return () => media.removeEventListener('change', sync)
  }, [preference])

  function update(next: Partial<Appearance>) {
    const value = { ...appearance, ...next }
    setPreference(value)
    try {
      localStorage.setItem(storageKey, JSON.stringify(value))
    } catch {
      /* Optional preference. */
    }
  }

  return (
    <footer className="site-footer">
      <span>© Zixiao Laboratories · 紫霄实验室</span>
      <AppearancePanel appearance={appearance} update={update} />
    </footer>
  )
}

export function Header() {
  return (
    <header className="site-header">
      <div className="header-inner">
        <a className="brand" href="/api/auth/entry">
          <img src={logo} alt="" width="36" height="36" />
          <span>
            <strong>紫霄实验室</strong>
            <small lang="en">Zixiao Laboratories</small>
          </span>
        </a>
        <nav aria-label="主导航">
          <Link to="/docs">
            <BookOpen aria-hidden /> <span>文档库</span>
          </Link>
          <Link to="/account">
            <Person aria-hidden /> <span>个人中心</span>
          </Link>
        </nav>
      </div>
    </header>
  )
}
