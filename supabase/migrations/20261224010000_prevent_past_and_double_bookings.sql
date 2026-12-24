-- ============================================================================
-- MediAI Hospital Platform
-- Migration: 20261224010000_prevent_past_and_double_bookings.sql
-- Purpose:
--   1. Enforce database-level past/current-time booking rejection in the
--      hospital timezone (Asia/Kolkata, IST / UTC+5:30).
--   2. Prevent double-booking of the same doctor slot and same patient slot
--      for active appointments ('Scheduled', 'Confirmed') via conditional
--      partial unique indexes (safe if historical duplicates exist).
--   3. Provide a server-only atomic booking RPC (service_role only) without
--      exposing privileges to anon or authenticated clients.
-- ============================================================================

-- 1. Trigger function: reject past/current active bookings in Asia/Kolkata
CREATE OR REPLACE FUNCTION public.validate_silver_appointment_booking()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_status_norm TEXT;
    v_old_status_norm TEXT;
    v_should_validate_time BOOLEAN := FALSE;
    v_now_ist TIMESTAMP WITHOUT TIME ZONE;
    v_slot_time_text TEXT;
    v_slot_ts TIMESTAMP WITHOUT TIME ZONE;
BEGIN
    v_status_norm := lower(coalesce(trim(NEW.status), 'scheduled'));

    -- Only enforce future datetime validation on active bookings
    IF v_status_norm NOT IN ('scheduled', 'confirmed') THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'INSERT' THEN
        v_should_validate_time := TRUE;
    ELSIF TG_OP = 'UPDATE' THEN
        v_old_status_norm := lower(coalesce(trim(OLD.status), ''));
        IF OLD.appointment_date IS DISTINCT FROM NEW.appointment_date
           OR OLD.appointment_time IS DISTINCT FROM NEW.appointment_time
           OR v_old_status_norm NOT IN ('scheduled', 'confirmed') THEN
            v_should_validate_time := TRUE;
        END IF;
    END IF;

    IF v_should_validate_time THEN
        v_slot_time_text := left(trim(coalesce(NEW.appointment_time::text, '')), 5);
        IF NEW.appointment_date IS NULL OR v_slot_time_text !~ '^\d{2}:\d{2}$' THEN
            RAISE EXCEPTION 'Invalid appointment date or time.'
                USING ERRCODE = 'invalid_datetime_format';
        END IF;

        v_slot_ts := NEW.appointment_date::date + v_slot_time_text::time;
        v_now_ist := timezone('Asia/Kolkata', now());

        IF v_slot_ts <= v_now_ist THEN
            RAISE EXCEPTION 'This appointment time has already passed. Please select a future time.'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_silver_appointment_booking ON public.silver_appointments;
CREATE TRIGGER trg_validate_silver_appointment_booking
    BEFORE INSERT OR UPDATE OF doctor_id, patient_id, appointment_date, appointment_time, status
    ON public.silver_appointments
    FOR EACH ROW
    EXECUTE FUNCTION public.validate_silver_appointment_booking();

-- 2. Partial unique indexes to prevent concurrent double-booking safely
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM public.silver_appointments
        WHERE status IN ('Scheduled', 'Confirmed')
        GROUP BY doctor_id, appointment_date, appointment_time
        HAVING count(*) > 1
    ) THEN
        CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_active_doctor_slot
            ON public.silver_appointments (doctor_id, appointment_date, appointment_time)
            WHERE status IN ('Scheduled', 'Confirmed');
    ELSE
        RAISE NOTICE 'Skipped idx_unique_active_doctor_slot because historical duplicate active doctor slots exist. Clean duplicates and re-run.';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM public.silver_appointments
        WHERE status IN ('Scheduled', 'Confirmed')
        GROUP BY patient_id, appointment_date, appointment_time
        HAVING count(*) > 1
    ) THEN
        CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_active_patient_slot
            ON public.silver_appointments (patient_id, appointment_date, appointment_time)
            WHERE status IN ('Scheduled', 'Confirmed');
    ELSE
        RAISE NOTICE 'Skipped idx_unique_active_patient_slot because historical duplicate active patient slots exist. Clean duplicates and re-run.';
    END IF;
END $$;

-- 3. Optional transactional RPC for server-side atomic booking (service_role only)
CREATE OR REPLACE FUNCTION public.book_appointment_atomic(
    p_patient_id VARCHAR,
    p_doctor_id VARCHAR,
    p_appointment_date DATE,
    p_appointment_time TEXT,
    p_consultation_type TEXT DEFAULT 'In-Person',
    p_reason TEXT DEFAULT NULL,
    p_symptoms TEXT DEFAULT NULL,
    p_notes TEXT DEFAULT NULL
)
RETURNS public.silver_appointments
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_slot_time_text TEXT;
    v_slot_ts TIMESTAMP WITHOUT TIME ZONE;
    v_now_ist TIMESTAMP WITHOUT TIME ZONE;
    v_doctor_active BOOLEAN;
    v_inserted public.silver_appointments;
BEGIN
    v_slot_time_text := left(trim(coalesce(p_appointment_time, '')), 5);
    IF p_appointment_date IS NULL OR v_slot_time_text !~ '^\d{2}:\d{2}$' THEN
        RAISE EXCEPTION 'Invalid appointment date or time.'
            USING ERRCODE = 'invalid_datetime_format';
    END IF;

    v_slot_ts := p_appointment_date + v_slot_time_text::time;
    v_now_ist := timezone('Asia/Kolkata', now());

    IF v_slot_ts <= v_now_ist THEN
        RAISE EXCEPTION 'This appointment time has already passed. Please select a future time.'
            USING ERRCODE = 'check_violation';
    END IF;

    -- Serialize concurrent attempts for the same doctor/date slot inside this transaction
    PERFORM pg_advisory_xact_lock(hashtext(p_doctor_id || ':' || p_appointment_date::text || ':' || v_slot_time_text));

    SELECT d.is_active
    INTO v_doctor_active
    FROM public.silver_doctors d
    WHERE d.doctor_id = p_doctor_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Doctor not found.'
            USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF NOT coalesce(v_doctor_active, FALSE) THEN
        RAISE EXCEPTION 'Selected doctor is currently not accepting appointments.'
            USING ERRCODE = 'check_violation';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.silver_appointments a
        WHERE a.doctor_id = p_doctor_id
          AND a.appointment_date = p_appointment_date
          AND left(a.appointment_time::text, 5) = v_slot_time_text
          AND a.status IN ('Scheduled', 'Confirmed')
    ) THEN
        RAISE EXCEPTION 'This doctor already has an active appointment at the requested time.'
            USING ERRCODE = 'unique_violation';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.silver_appointments a
        WHERE a.patient_id = p_patient_id
          AND a.appointment_date = p_appointment_date
          AND left(a.appointment_time::text, 5) = v_slot_time_text
          AND a.status IN ('Scheduled', 'Confirmed')
    ) THEN
        RAISE EXCEPTION 'Patient already has an active appointment at the requested time.'
            USING ERRCODE = 'unique_violation';
    END IF;

    INSERT INTO public.silver_appointments (
        patient_id,
        doctor_id,
        appointment_date,
        appointment_time,
        consultation_type,
        reason,
        symptoms,
        notes,
        status
    )
    VALUES (
        p_patient_id,
        p_doctor_id,
        p_appointment_date,
        v_slot_time_text,
        coalesce(nullif(trim(p_consultation_type), ''), 'In-Person'),
        p_reason,
        p_symptoms,
        p_notes,
        'Scheduled'
    )
    RETURNING * INTO v_inserted;

    RETURN v_inserted;
END;
$$;

REVOKE ALL ON FUNCTION public.book_appointment_atomic(VARCHAR, VARCHAR, DATE, TEXT, TEXT, TEXT, TEXT, TEXT)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.book_appointment_atomic(VARCHAR, VARCHAR, DATE, TEXT, TEXT, TEXT, TEXT, TEXT)
    TO service_role;
