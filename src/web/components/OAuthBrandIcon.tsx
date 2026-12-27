// Crisp inline SVG logos for common OAuth 2.0 / OIDC providers, with a generic fallback.
import { KeyRound } from 'lucide-react';
import type { OAuthBrand } from '../../shared/oauth';
import { cn } from '../lib/utils';

export function OAuthBrandIcon({ brand, className }: { brand: OAuthBrand; className?: string }) {
  const cls = cn('h-4 w-4 shrink-0', className);
  switch (brand) {
    case 'google':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path
            fill="#4285F4"
            d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"
          />
          <path
            fill="#34A853"
            d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z"
          />
          <path
            fill="#FBBC05"
            d="M5.27 14.29A7.18 7.18 0 0 1 4.9 12c0-.79.14-1.57.37-2.29V6.62H1.29A11.96 11.96 0 0 0 0 12c0 1.92.46 3.74 1.29 5.38l3.98-3.09z"
          />
          <path
            fill="#EA4335"
            d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"
          />
        </svg>
      );
    case 'github':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" className={cls} aria-hidden="true">
          <path d="M12 .5C5.65.5.5 5.65.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.56v-2c-3.2.7-3.87-1.36-3.87-1.36-.52-1.33-1.28-1.69-1.28-1.69-1.05-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.23-1.28-5.23-5.68 0-1.25.45-2.28 1.18-3.08-.12-.29-.51-1.46.11-3.04 0 0 .97-.31 3.17 1.18a10.96 10.96 0 0 1 5.76 0c2.2-1.49 3.17-1.18 3.17-1.18.62 1.58.23 2.75.11 3.04.74.8 1.18 1.83 1.18 3.08 0 4.41-2.69 5.39-5.25 5.67.41.36.78 1.06.78 2.13v3.16c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5z" />
        </svg>
      );
    case 'microsoft':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect x="1" y="1" width="10" height="10" fill="#F25022" />
          <rect x="13" y="1" width="10" height="10" fill="#7FBA00" />
          <rect x="1" y="13" width="10" height="10" fill="#00A4EF" />
          <rect x="13" y="13" width="10" height="10" fill="#FFB900" />
        </svg>
      );
    case 'gitlab':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <path
            fill="#E24329"
            d="M12 21.8 16.4 8.3H7.6L12 21.8z"
          />
          <path
            fill="#FC6D26"
            d="M12 21.8 7.6 8.3H1.4L12 21.8z"
          />
          <path
            fill="#FCA326"
            d="M1.4 8.3.1 12.4a.9.9 0 0 0 .33 1L12 21.8 1.4 8.3z"
          />
          <path
            fill="#E24329"
            d="M1.4 8.3h6.2L4.94.12a.45.45 0 0 0-.86 0L1.4 8.3z"
          />
          <path
            fill="#FC6D26"
            d="M12 21.8 16.4 8.3h6.2L12 21.8z"
          />
          <path
            fill="#FCA326"
            d="M22.6 8.3l1.3 4.1a.9.9 0 0 1-.33 1L12 21.8 22.6 8.3z"
          />
          <path
            fill="#E24329"
            d="M22.6 8.3h-6.2L19.06.12a.45.45 0 0 1 .86 0L22.6 8.3z"
          />
        </svg>
      );
    case 'discord':
      return (
        <svg viewBox="0 0 24 24" fill="#5865F2" className={cls} aria-hidden="true">
          <path d="M20.32 4.37a19.8 19.8 0 0 0-4.9-1.52.07.07 0 0 0-.08.04c-.21.38-.45.87-.62 1.26a18.3 18.3 0 0 0-5.44 0 12.7 12.7 0 0 0-.63-1.26.08.08 0 0 0-.08-.04c-1.7.29-3.36.8-4.9 1.52a.07.07 0 0 0-.03.03C.53 9.05-.32 13.58.1 18.06c0 .02.01.04.03.06a19.9 19.9 0 0 0 5.99 3.03.08.08 0 0 0 .08-.03c.46-.63.87-1.3 1.22-2a.07.07 0 0 0-.04-.1 13.1 13.1 0 0 1-1.87-.9.08.08 0 0 1-.01-.12c.13-.09.25-.19.37-.29a.07.07 0 0 1 .08-.01c3.93 1.79 8.18 1.79 12.06 0a.07.07 0 0 1 .08.01c.12.1.24.2.37.29a.08.08 0 0 1-.01.13c-.6.35-1.22.65-1.87.9a.07.07 0 0 0-.04.1c.36.7.77 1.37 1.22 2a.08.08 0 0 0 .08.03 19.8 19.8 0 0 0 6-3.03.08.08 0 0 0 .03-.06c.5-5.17-.84-9.67-3.55-13.66a.06.06 0 0 0-.03-.03zM8.02 15.33c-1.18 0-2.16-1.08-2.16-2.42 0-1.33.96-2.42 2.16-2.42 1.21 0 2.18 1.1 2.16 2.42 0 1.34-.96 2.42-2.16 2.42zm7.97 0c-1.18 0-2.16-1.08-2.16-2.42 0-1.33.96-2.42 2.16-2.42 1.21 0 2.18 1.1 2.16 2.42 0 1.34-.95 2.42-2.16 2.42z" />
        </svg>
      );
    case 'apple':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" className={cls} aria-hidden="true">
          <path d="M17.05 20.28c-.98.95-2.05.8-3.08.35-1.09-.46-2.09-.48-3.24 0-1.44.62-2.2.44-3.06-.35C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.12 2.65.72 3.4 1.8-3.12 1.87-2.38 5.98.48 7.13-.57 1.5-1.31 2.99-2.54 4.08zM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25z" />
        </svg>
      );
    case 'authentik':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#FD4B2D" />
          <path
            fill="#FFFFFF"
            d="M12 6.2 7.2 17.5h2.3l1-2.5h3l1 2.5h2.3L12 6.2zm-.8 6.8.8-2.2.8 2.2h-1.6z"
          />
        </svg>
      );
    case 'keycloak':
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden="true">
          <polygon points="12,1.5 21.5,7 21.5,17 12,22.5 2.5,17 2.5,7" fill="#008AAA" />
          <circle cx="10.2" cy="11.5" r="3" fill="none" stroke="#FFFFFF" strokeWidth="2" />
          <path d="M13 11.5h4.5M15.8 11.5v2.2" fill="none" stroke="#FFFFFF" strokeWidth="2" strokeLinecap="round" />
        </svg>
      );
    default:
      return <KeyRound className={cls} />;
  }
}
