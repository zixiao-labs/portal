import { ChevronUp, Display, Moon, Palette, Sun } from '@gravity-ui/icons'
import { Popover, Select } from '@zixiao-labs/ui-kits-react'
import { themePresets } from '@zixiao-labs/ui-kits-react/theme'
import { styles, type Appearance } from './appearance'

const palettes = [
  ...Object.entries(themePresets).map(([id, preset]) => ({
    id,
    label: preset.name,
    icon: <span className="palette-swatch" style={{ backgroundColor: preset.primary }} />,
  })),
  { id: 'native', label: '组件原色', icon: <Palette aria-hidden /> },
]
const componentStyles = Object.entries(styles).map(([id, label]) => ({ id, label }))
const modes = [
  { id: 'system', label: '跟随系统', icon: <Display aria-hidden /> },
  { id: 'light', label: '浅色', icon: <Sun aria-hidden /> },
  { id: 'dark', label: '深色', icon: <Moon aria-hidden /> },
]

export function AppearancePanel({
  appearance,
  update,
}: {
  appearance: Appearance
  update: (next: Partial<Appearance>) => void
}) {
  return (
    <Popover
      title="外观设置"
      placement="top end"
      className="appearance-panel"
      trigger={
        <button className="appearance" type="button">
          <Palette aria-hidden width={16} height={16} /> 外观
          <ChevronUp aria-hidden width={14} height={14} />
        </button>
      }
    >
      <div className="appearance-fields">
        <Select
          label="配色"
          items={palettes}
          value={appearance.palette}
          onChange={(palette) => palette && update({ palette: palette as Appearance['palette'] })}
        />
        <Select
          label="组件风格"
          items={componentStyles}
          value={appearance.style}
          onChange={(style) => style && update({ style: style as Appearance['style'] })}
        />
        <Select
          label="明暗"
          items={modes}
          value={appearance.mode}
          onChange={(mode) => mode && update({ mode: mode as Appearance['mode'] })}
        />
      </div>
    </Popover>
  )
}
