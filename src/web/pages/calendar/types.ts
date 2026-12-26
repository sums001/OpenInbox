import type { CSSProperties } from 'react';

export type CalendarView = 'month' | 'week' | 'day' | 'agenda';

export type RecurrenceFreq = 'NONE' | 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
export type RecurrenceEndType = 'never' | 'until' | 'count';

export const CALENDAR_COLORS = [
  { hex: '#4f46e5', name: 'Indigo' },
  { hex: '#2563eb', name: 'Blue' },
  { hex: '#0d9488', name: 'Teal' },
  { hex: '#16a34a', name: 'Green' },
  { hex: '#d97706', name: 'Amber' },
  { hex: '#ea580c', name: 'Orange' },
  { hex: '#dc2626', name: 'Red' },
  { hex: '#db2777', name: 'Pink' },
  { hex: '#7c3aed', name: 'Violet' },
  { hex: '#475569', name: 'Slate' },
] as const;

export function isValidHexColor(v: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(v.trim());
}

export function normalizeHexColor(v: string, fallback = '#4f46e5'): string {
  const t = v.trim();
  return isValidHexColor(t) ? t.toLowerCase() : fallback;
}

// Adaptive event chip styling using color-mix so any hex color reads clearly in light and dark mode.
export function calendarChipStyle(hex: string): CSSProperties {
  const color = normalizeHexColor(hex);
  return {
    background: `color-mix(in oklch, ${color} 16%, var(--surface))`,
    color: `color-mix(in oklch, ${color} 78%, var(--text))`,
    borderColor: `color-mix(in oklch, ${color} 38%, var(--border))`,
  };
}

export function calendarSolidChipStyle(hex: string): CSSProperties {
  const color = normalizeHexColor(hex);
  return {
    background: `color-mix(in oklch, ${color} 20%, var(--surface))`,
    color: `color-mix(in oklch, ${color} 80%, var(--text))`,
    borderLeft: `3px solid ${color}`,
    borderTop: `1px solid color-mix(in oklch, ${color} 28%, var(--border))`,
    borderRight: `1px solid color-mix(in oklch, ${color} 28%, var(--border))`,
    borderBottom: `1px solid color-mix(in oklch, ${color} 28%, var(--border))`,
  };
}

export interface CalendarRecord {
  id: number;
  ownerUserId: number;
  ownerEmail: string;
  ownerName: string;
  isOwner: boolean;
  permission: 'owner' | 'write' | 'read';
  name: string;
  description: string;
  color: string;
  colorOverride?: string | null;
  isDefault: boolean;
  isVisible: boolean;
  icsShareEnabled: boolean;
  icsShareToken: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CalendarSubscriptionRecord {
  id: number;
  name: string;
  url: string;
  color: string;
  isVisible: boolean;
  lastSyncedAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CalendarShareRecord {
  id: number;
  userId: number;
  email: string;
  name: string;
  permission: 'read' | 'write';
  createdAt: number;
}

export interface CalendarOccurrence {
  id: string;
  eventId: number;
  calendarId: number;
  source: 'calendar' | 'subscription';
  subscriptionId?: number;
  uid: string;
  title: string;
  description: string;
  location: string;
  startAt: number;
  endAt: number;
  allDay: boolean;
  timezone: string;
  rrule: string | null;
  instanceStartAt?: number;
  recurrenceParentId?: number | null;
  isRecurring?: boolean;
  calendarName: string;
  calendarColor: string;
  canEdit: boolean;
  organizerName?: string;
  organizerEmail?: string;
}

export interface EventFormValues {
  calendarId: number;
  title: string;
  description: string;
  location: string;
  allDay: boolean;
  startDate: string; // YYYY-MM-DD
  startTime: string; // HH:mm
  endDate: string; // YYYY-MM-DD (inclusive in the UI form)
  endTime: string; // HH:mm
  timezone: string;
  rrule: string | null;
  freq: RecurrenceFreq;
  endType: RecurrenceEndType;
  untilDate: string; // YYYY-MM-DD
  count: number;
}
