/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppointmentRecord, NotificationItem } from '../types/patient';

export interface AppointmentNotificationInput {
  patientId: string;
  appointmentId: string;
  doctorName: string;
  specialty?: string | null;
  appointmentDate: string;
  appointmentTime: string;
  status: string;
  eventKind?: 'booked' | 'confirmed' | 'rescheduled' | 'cancelled' | 'completed' | 'status_change';
}

function isMissingNotificationsTableError(error: any): boolean {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || '').toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('patient_notifications') &&
      (msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('not found'))
  );
}

export function buildAppointmentEventKey(
  appointmentId: string,
  status: string,
  appointmentDate: string,
  appointmentTime: string,
  eventKind?: AppointmentNotificationInput['eventKind']
): string {
  const cleanTime = String(appointmentTime || '').trim().slice(0, 5);
  const statusNorm = String(status || 'scheduled').trim().toLowerCase();
  if (eventKind === 'rescheduled') {
    return `apt:${appointmentId}:rescheduled:${appointmentDate}_${cleanTime}`;
  }
  return `apt:${appointmentId}:status:${statusNorm}:${appointmentDate}_${cleanTime}`;
}

function formatAppointmentNotificationCopy(input: AppointmentNotificationInput): {
  title: string;
  message: string;
  eventKey: string;
} {
  const cleanTime = String(input.appointmentTime || '').trim().slice(0, 5);
  const doctorLabel = input.doctorName?.trim() || 'your doctor';
  const statusNorm = String(input.status || 'Scheduled').trim().toLowerCase();
  const kind = input.eventKind;
  const eventKey = buildAppointmentEventKey(
    input.appointmentId,
    input.status,
    input.appointmentDate,
    cleanTime,
    kind
  );

  if (kind === 'rescheduled') {
    return {
      eventKey,
      title: 'Appointment Rescheduled',
      message: `Rescheduled with ${doctorLabel} to ${input.appointmentDate} at ${cleanTime} (ID: ${input.appointmentId}).`,
    };
  }
  if (kind === 'cancelled' || statusNorm === 'cancelled') {
    return {
      eventKey,
      title: 'Appointment Cancelled',
      message: `Your appointment with ${doctorLabel} on ${input.appointmentDate} at ${cleanTime} was cancelled (ID: ${input.appointmentId}).`,
    };
  }
  if (kind === 'completed' || statusNorm === 'completed') {
    return {
      eventKey,
      title: 'Appointment Completed',
      message: `Your visit with ${doctorLabel} on ${input.appointmentDate} at ${cleanTime} is marked completed (ID: ${input.appointmentId}).`,
    };
  }
  if (kind === 'confirmed' || statusNorm === 'confirmed') {
    return {
      eventKey,
      title: 'Appointment Confirmed',
      message: `Confirmed with ${doctorLabel} on ${input.appointmentDate} at ${cleanTime} (ID: ${input.appointmentId}).`,
    };
  }
  if (kind === 'booked' || statusNorm === 'scheduled') {
    return {
      eventKey,
      title: 'Appointment Scheduled',
      message: `Booked with ${doctorLabel} on ${input.appointmentDate} at ${cleanTime} (ID: ${input.appointmentId}).`,
    };
  }
  return {
    eventKey,
    title: `Appointment Update: ${input.status}`,
    message: `Status updated to ${input.status} for ${doctorLabel} on ${input.appointmentDate} at ${cleanTime} (ID: ${input.appointmentId}).`,
  };
}

function formatRelativeTimestamp(isoOrDate?: string | null): string {
  if (!isoOrDate) return 'Recently';
  const parsed = new Date(isoOrDate);
  if (Number.isNaN(parsed.getTime())) return String(isoOrDate);
  const diffMs = Date.now() - parsed.getTime();
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHrs = Math.floor(diffMin / 60);
  if (diffHrs < 24) return `${diffHrs}h ago`;
  return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function deriveNotificationFromAppointment(apt: AppointmentRecord): NotificationItem {
  const cleanTime = String(apt.appointment_time || '').trim().slice(0, 5);
  const rawSpecialty = String(apt.specialty || apt.specialization || '').trim();
  const validSpecialty =
    rawSpecialty && !/^\*+$/.test(rawSpecialty) && !rawSpecialty.includes('****')
      ? rawSpecialty
      : undefined;
  const copy = formatAppointmentNotificationCopy({
    patientId: apt.patient_id,
    appointmentId: apt.appointment_id,
    doctorName: apt.doctor_name || 'Assigned Physician',
    specialty: validSpecialty,
    appointmentDate: apt.appointment_date,
    appointmentTime: cleanTime,
    status: apt.status,
  });

  return {
    id: copy.eventKey,
    event_key: copy.eventKey,
    appointment_id: apt.appointment_id,
    title: copy.title,
    message: copy.message,
    timestamp: formatRelativeTimestamp(apt.created_at || apt.appointment_date),
    created_at: apt.created_at || apt.appointment_date,
    type: 'appointment',
    status: apt.status,
    doctor_name: apt.doctor_name,
    specialty: validSpecialty,
    appointment_date: apt.appointment_date,
    appointment_time: cleanTime,
    read: false,
  };
}

/**
 * Inserts a deduplicated notification record ONLY after database confirmation.
 * Gracefully degrades if the patient_notifications table migration has not been applied yet.
 */
export async function upsertAppointmentNotification(
  admin: SupabaseClient,
  input: AppointmentNotificationInput
): Promise<{ persisted: boolean; tableMissing?: boolean; eventKey: string }> {
  const cleanTime = String(input.appointmentTime || '').trim().slice(0, 5);
  const rawSpecialty = String(input.specialty || '').trim();
  const validSpecialty =
    rawSpecialty && !/^\*+$/.test(rawSpecialty) && !rawSpecialty.includes('****')
      ? rawSpecialty
      : null;

  const copy = formatAppointmentNotificationCopy({
    ...input,
    appointmentTime: cleanTime,
    specialty: validSpecialty,
  });

  try {
    const { error } = await admin.from('patient_notifications').upsert(
      {
        patient_id: input.patientId,
        appointment_id: input.appointmentId,
        event_key: copy.eventKey,
        title: copy.title,
        message: copy.message,
        type: 'appointment',
        status: input.status,
        doctor_name: input.doctorName || 'Assigned Physician',
        specialty: validSpecialty,
        appointment_date: input.appointmentDate,
        appointment_time: cleanTime,
        is_read: false,
      },
      {
        onConflict: 'patient_id,event_key',
        ignoreDuplicates: true,
      }
    );

    if (error) {
      if (isMissingNotificationsTableError(error)) {
        return { persisted: false, tableMissing: true, eventKey: copy.eventKey };
      }
      console.warn('[MediAI][Notifications] Failed to persist notification:', error.message);
      return { persisted: false, eventKey: copy.eventKey };
    }

    return { persisted: true, eventKey: copy.eventKey };
  } catch (err: any) {
    console.warn('[MediAI][Notifications] Exception persisting notification:', err?.message || err);
    return { persisted: false, eventKey: copy.eventKey };
  }
}

/**
 * Loads patient notifications from public.patient_notifications when available,
 * and ensures every confirmed appointment in silver_appointments has a single
 * deduplicated notification entry without ever fabricating data.
 */
export async function loadPatientNotifications(
  admin: SupabaseClient,
  patientId: string,
  appointments: AppointmentRecord[]
): Promise<{ notifications: NotificationItem[]; source: 'database' | 'derived_from_appointments' }> {
  const derivedByKey = new Map<string, NotificationItem>();

  // Sort most recent created_at / date first for clean notification ordering
  const sortedAppointments = [...appointments].sort((a, b) => {
    const aKey = String(a.created_at || a.appointment_date || '');
    const bKey = String(b.created_at || b.appointment_date || '');
    return bKey.localeCompare(aKey);
  });

  for (const apt of sortedAppointments.slice(0, 25)) {
    const derived = deriveNotificationFromAppointment(apt);
    const key = derived.event_key || derived.id;
    if (!derivedByKey.has(key)) {
      derivedByKey.set(key, derived);
    }
  }

  try {
    const { data: rows, error } = await admin
      .from('patient_notifications')
      .select(
        'id, patient_id, appointment_id, event_key, title, message, type, status, doctor_name, specialty, appointment_date, appointment_time, is_read, created_at'
      )
      .eq('patient_id', patientId)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) {
      if (isMissingNotificationsTableError(error)) {
        return {
          notifications: Array.from(derivedByKey.values()),
          source: 'derived_from_appointments',
        };
      }
      console.warn('[MediAI][Notifications] Error reading patient_notifications:', error.message);
      return {
        notifications: Array.from(derivedByKey.values()),
        source: 'derived_from_appointments',
      };
    }

    const dbNotifications: NotificationItem[] = [];
    const seenEventKeys = new Set<string>();

    for (const row of rows || []) {
      const eventKey = String(row.event_key || row.id);
      if (seenEventKeys.has(eventKey)) continue;
      seenEventKeys.add(eventKey);

      dbNotifications.push({
        id: String(row.id),
        event_key: eventKey,
        appointment_id: row.appointment_id || undefined,
        title: String(row.title || 'Appointment Update'),
        message: String(row.message || ''),
        timestamp: formatRelativeTimestamp(row.created_at),
        created_at: row.created_at || undefined,
        type: (row.type || 'appointment') as NotificationItem['type'],
        status: row.status || undefined,
        doctor_name: row.doctor_name || undefined,
        specialty: row.specialty || undefined,
        appointment_date: row.appointment_date || undefined,
        appointment_time: row.appointment_time ? String(row.appointment_time).slice(0, 5) : undefined,
        read: Boolean(row.is_read),
      });
    }

    // Backfill display for any existing appointment not yet in patient_notifications (without duplicates)
    for (const [eventKey, derived] of derivedByKey.entries()) {
      if (!seenEventKeys.has(eventKey)) {
        seenEventKeys.add(eventKey);
        dbNotifications.push(derived);
      }
    }

    return {
      notifications: dbNotifications,
      source: 'database',
    };
  } catch {
    return {
      notifications: Array.from(derivedByKey.values()),
      source: 'derived_from_appointments',
    };
  }
}

export async function markPatientNotificationsRead(
  admin: SupabaseClient,
  patientId: string,
  notificationIds?: string[]
): Promise<{ success: boolean; persisted: boolean }> {
  try {
    let query = admin
      .from('patient_notifications')
      .update({ is_read: true })
      .eq('patient_id', patientId)
      .eq('is_read', false);

    if (Array.isArray(notificationIds) && notificationIds.length > 0) {
      const uuidIds = notificationIds.filter((id) =>
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
      );
      if (uuidIds.length === 0) {
        return { success: true, persisted: false };
      }
      query = query.in('id', uuidIds);
    }

    const { error } = await query;
    if (error) {
      if (isMissingNotificationsTableError(error)) {
        return { success: true, persisted: false };
      }
      console.warn('[MediAI][Notifications] Error marking read:', error.message);
      return { success: false, persisted: false };
    }

    return { success: true, persisted: true };
  } catch {
    return { success: false, persisted: false };
  }
}
