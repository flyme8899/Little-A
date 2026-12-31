// Little A Stock（小A看盘）几何主标识：A 字折线包裹中央多头 K 线
// 使用 currentColor 继承父级颜色，自动适配浅色 / 深色主题与品牌色。
import { DEFAULT_BRAND } from '@/lib/brand'

interface LogoProps {
  className?: string
  size?: number
  style?: React.CSSProperties
  label?: string
}

export function Logo({ className, size = 32, style, label = DEFAULT_BRAND.ariaLabel }: LogoProps) {
  return (
    <svg
      viewBox="0 0 32 32"
      width={size}
      height={size}
      fill="none"
      className={className}
      style={style}
      role="img"
      aria-label={label}
    >
      {/* 几何 A 字主体 */}
      <path
        d="M6.5 27 L16 5 L25.5 27"
        stroke="currentColor"
        strokeWidth="2.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* 中央 K 线影线 */}
      <line
        x1="16"
        y1="15"
        x2="16"
        y2="26.8"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeOpacity="0.65"
      />
      {/* 中央 K 线实体 */}
      <rect
        x="13.5"
        y="18.2"
        width="5"
        height="5.6"
        rx="1"
        fill="currentColor"
      />
    </svg>
  )
}
