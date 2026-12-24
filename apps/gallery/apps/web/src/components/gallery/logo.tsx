/** The gallery mark: six dots in a loose ring, in the current text color. */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 36 36" fill="currentColor" aria-hidden="true" className={className}>
      <circle cx="13" cy="11" r="2.5" />
      <circle cx="20" cy="10" r="2.5" />
      <circle cx="24" cy="16" r="2.5" />
      <circle cx="22" cy="23" r="2.5" />
      <circle cx="14" cy="24" r="2.5" />
      <circle cx="10" cy="18" r="2.5" />
    </svg>
  );
}
