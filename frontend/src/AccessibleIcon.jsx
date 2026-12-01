// Símbolo internacional de accesibilidad (silla de ruedas), dibujado en SVG para que
// escale nítido y tome el color del texto (currentColor).
export default function AccessibleIcon({ className = '', title }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="currentColor"
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : 'true'}
      aria-label={title}
    >
      <circle cx="11.2" cy="3.6" r="2.1" />
      <path d="M10 7.2a1.2 1.2 0 0 1 2.4 0V11h4.1a1 1 0 0 1 .92.6l2.2 5.1 1.05-.42a1 1 0 1 1 .74 1.86l-1.95.78a1 1 0 0 1-1.29-.53L16 13H11.2A1.2 1.2 0 0 1 10 11.8Z" />
      <path d="M8.4 10.1a.9.9 0 0 1 .4 1.73 4.6 4.6 0 1 0 6.2 5.42.9.9 0 1 1 1.74.48A6.4 6.4 0 1 1 7.9 10.2a.9.9 0 0 1 .5-.1Z" />
    </svg>
  )
}
