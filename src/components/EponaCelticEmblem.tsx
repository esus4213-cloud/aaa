export function EponaCelticEmblem({
  className = 'w-6 h-6',
}: {
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={className}
    >
      {/* Subtle Celtic triquetra + Epona crest ring */}
      <circle
        cx="18"
        cy="18"
        r="15.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeOpacity="0.65"
      />
      <path
        d="M18 6.5C21.8 11.2 21.8 18.2 18 22.8C14.2 18.2 14.2 11.2 18 6.5Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <path
        d="M8.5 23.5C12.2 18.6 18.4 17.2 23.6 19.6C19.8 24.4 13.6 25.8 8.5 23.5Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <path
        d="M27.5 23.5C23.8 18.6 17.6 17.2 12.4 19.6C16.2 24.4 22.4 25.8 27.5 23.5Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <circle cx="18" cy="18" r="2.1" fill="currentColor" />
    </svg>
  );
}

export function CelticHairlineDivider({ className = '' }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={`flex items-center gap-3 text-amber-700/60 dark:text-amber-400/55 ${className}`}
    >
      <div className="h-px flex-1 bg-slate-200 dark:bg-slate-800" />
      <EponaCelticEmblem className="w-4 h-4 shrink-0" />
      <div className="h-px flex-1 bg-slate-200 dark:bg-slate-800" />
    </div>
  );
}
