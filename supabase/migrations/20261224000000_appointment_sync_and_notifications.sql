-- ============================================================================
-- MediAI Hospital Platform
-- Migration: 20261224000000_appointment_sync_and_notifications.sql
-- Purpose:
--   1. Create patient_notifications table with strict RLS & deduplication key.
--   2. Enable Supabase Realtime publication for silver_appointments &
--      patient_notifications idempotently.
--   3. Create trigger to record deduplicated appointment confirmation,
--      reschedule, and status-change notifications for the patient.
-- ============================================================================

-- 1. Patient Notifications table (DB-backed, deduplicated per event_key)
CREATE TABLE IF NOT EXISTS public.patient_notifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    patient_id VARCHAR(50) NOT NULL REFERENCES public.silver_patients(patient_id) ON DELETE CASCADE,
    appointment_id VARCHAR(50) REFERENCES public.silver_appointments(appointment_id) ON DELETE SET NULL,
    event_key TEXT NOT NULL,
    title VARCHAR(180) NOT NULL,
    message TEXT NOT NULL,
    type VARCHAR(40) NOT NULL DEFAULT 'appointment'
        CHECK (type IN ('appointment', 'lab', 'prescription', 'feedback', 'general')),
    status VARCHAR(50),
    doctor_name VARCHAR(200),
    specialty VARCHAR(150),
    appointment_date DATE,
    appointment_time VARCHAR(10),
    is_read BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    UNIQUE (patient_id, event_key)
);

CREATE INDEX IF NOT EXISTS idx_patient_notifications_patient_created
    ON public.patient_notifications(patient_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_patient_notifications_patient_unread
    ON public.patient_notifications(patient_id, is_read)
    WHERE is_read = FALSE;

-- 2. Strict Row Level Security (RLS)
ALTER TABLE public.patient_notifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Patients can view own notifications" ON public.patient_notifications;
CREATE POLICY "Patients can view own notifications"
    ON public.patient_notifications FOR SELECT
    TO authenticated
    USING (patient_id = public.get_current_patient_id());

DROP POLICY IF EXISTS "Patients can mark own notifications read" ON public.patient_notifications;
CREATE POLICY "Patients can mark own notifications read"
    ON public.patient_notifications FOR UPDATE
    TO authenticated
    USING (patient_id = public.get_current_patient_id())
    WITH CHECK (patient_id = public.get_current_patient_id());

DROP POLICY IF EXISTS "Clinical staff and admin can manage notifications" ON public.patient_notifications;
CREATE POLICY "Clinical staff and admin can manage notifications"
    ON public.patient_notifications FOR ALL
    TO authenticated
    USING (public.get_current_role() IN ('doctor', 'staff', 'admin'))
    WITH CHECK (public.get_current_role() IN ('doctor', 'staff', 'admin'));

-- 3. Enable Supabase Realtime publication idempotently
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
        IF NOT EXISTS (
            SELECT 1
            FROM pg_publication_tables
            WHERE pubname = 'supabase_realtime'
              AND schemaname = 'public'
              AND tablename = 'silver_appointments'
        ) THEN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.silver_appointments;
        END IF;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_publication_tables
            WHERE pubname = 'supabase_realtime'
              AND schemaname = 'public'
              AND tablename = 'patient_notifications'
        ) THEN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.patient_notifications;
        END IF;
    END IF;
END $$;

-- 4. Automatic deduplicated notification trigger for appointment inserts & updates
CREATE OR REPLACE FUNCTION public.notify_patient_on_appointment_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_doctor_name TEXT;
    v_specialty TEXT;
    v_time_label TEXT;
    v_event_key TEXT;
    v_title TEXT;
    v_message TEXT;
    v_status_norm TEXT;
    v_is_reschedule BOOLEAN := FALSE;
BEGIN
    v_status_norm := lower(coalesce(NEW.status, 'scheduled'));
    v_time_label := left(coalesce(NEW.appointment_time::text, ''), 5);

    SELECT d.doctor_name, d.specialty
    INTO v_doctor_name, v_specialty
    FROM public.silver_doctors d
    WHERE d.doctor_id = NEW.doctor_id;

    v_doctor_name := coalesce(nullif(trim(v_doctor_name), ''), 'your doctor');

    IF TG_OP = 'INSERT' THEN
        v_event_key := format('apt:%s:status:%s:%s_%s', NEW.appointment_id, v_status_norm, NEW.appointment_date, v_time_label);
        IF v_status_norm = 'confirmed' THEN
            v_title := 'Appointment Confirmed';
            v_message := format('Confirmed with %s on %s at %s (ID: %s).', v_doctor_name, NEW.appointment_date, v_time_label, NEW.appointment_id);
        ELSE
            v_title := 'Appointment Scheduled';
            v_message := format('Booked with %s on %s at %s (ID: %s).', v_doctor_name, NEW.appointment_date, v_time_label, NEW.appointment_id);
        END IF;
    ELSIF TG_OP = 'UPDATE' THEN
        IF OLD.appointment_date IS DISTINCT FROM NEW.appointment_date
           OR OLD.appointment_time IS DISTINCT FROM NEW.appointment_time THEN
            v_is_reschedule := TRUE;
        END IF;

        IF NOT v_is_reschedule AND OLD.status IS NOT DISTINCT FROM NEW.status THEN
            RETURN NEW;
        END IF;

        IF v_is_reschedule AND (OLD.status IS NOT DISTINCT FROM NEW.status OR v_status_norm IN ('scheduled', 'confirmed')) THEN
            v_event_key := format('apt:%s:rescheduled:%s_%s', NEW.appointment_id, NEW.appointment_date, v_time_label);
            v_title := 'Appointment Rescheduled';
            v_message := format('Rescheduled with %s to %s at %s (ID: %s).', v_doctor_name, NEW.appointment_date, v_time_label, NEW.appointment_id);
        ELSE
            v_event_key := format('apt:%s:status:%s:%s_%s', NEW.appointment_id, v_status_norm, NEW.appointment_date, v_time_label);
            IF v_status_norm = 'confirmed' THEN
                v_title := 'Appointment Confirmed';
                v_message := format('Your appointment with %s on %s at %s is confirmed (ID: %s).', v_doctor_name, NEW.appointment_date, v_time_label, NEW.appointment_id);
            ELSIF v_status_norm = 'cancelled' THEN
                v_title := 'Appointment Cancelled';
                v_message := format('Your appointment with %s on %s at %s was cancelled (ID: %s).', v_doctor_name, NEW.appointment_date, v_time_label, NEW.appointment_id);
            ELSIF v_status_norm = 'completed' THEN
                v_title := 'Appointment Completed';
                v_message := format('Your visit with %s on %s at %s is marked completed (ID: %s).', v_doctor_name, NEW.appointment_date, v_time_label, NEW.appointment_id);
            ELSE
                v_title := format('Appointment Update: %s', NEW.status);
                v_message := format('Status updated to %s for %s on %s at %s (ID: %s).', NEW.status, v_doctor_name, NEW.appointment_date, v_time_label, NEW.appointment_id);
            END IF;
        END IF;
    ELSE
        RETURN NEW;
    END IF;

    INSERT INTO public.patient_notifications (
        patient_id,
        appointment_id,
        event_key,
        title,
        message,
        type,
        status,
        doctor_name,
        specialty,
        appointment_date,
        appointment_time,
        is_read
    )
    VALUES (
        NEW.patient_id,
        NEW.appointment_id,
        v_event_key,
        v_title,
        v_message,
        'appointment',
        NEW.status,
        v_doctor_name,
        v_specialty,
        NEW.appointment_date,
        v_time_label,
        FALSE
    )
    ON CONFLICT (patient_id, event_key) DO NOTHING;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_notify_patient_on_appointment_change ON public.silver_appointments;
CREATE TRIGGER trg_notify_patient_on_appointment_change
    AFTER INSERT OR UPDATE OF status, appointment_date, appointment_time
    ON public.silver_appointments
    FOR EACH ROW
    EXECUTE FUNCTION public.notify_patient_on_appointment_change();
