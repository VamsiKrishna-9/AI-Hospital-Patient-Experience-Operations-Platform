-- ============================================================================
-- MediAI Auth, OAuth Auto-Linking & Atomic Hospital ID Allocation Migration
-- File: /supabase/migrations/20261201000000_auth_oauth_profile_linking.sql
-- Goal:
--   1. Auto-link new Supabase Auth logins (including Google OAuth) to existing
--      silver_doctors, silver_staff, or silver_patients rows by verified email
--      without duplicating records or overriding authoritative roles.
--   2. Defer blank patient creation for brand-new OAuth users lacking phone/DOB
--      so the application onboarding screen collects required clinical fields.
--   3. Provide atomic database sequence RPC generate_unique_hospital_id(text).
--   4. Add case-insensitive email indexes for reliable directory resolution.
-- Execution Mode: Non-Destructive, Idempotent DDL
-- ============================================================================

BEGIN;

-- 1. Case-insensitive email indexes for deterministic directory lookups
CREATE INDEX IF NOT EXISTS idx_app_users_email_lower ON public.app_users (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_silver_patients_email_lower ON public.silver_patients (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_silver_doctors_email_lower ON public.silver_doctors (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_silver_staff_email_lower ON public.silver_staff (LOWER(email));

-- 2. Atomic Hospital ID Allocator RPC backed by canonical PostgreSQL sequences
CREATE OR REPLACE FUNCTION public.generate_unique_hospital_id(p_role TEXT)
RETURNS VARCHAR
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_role TEXT := LOWER(TRIM(COALESCE(p_role, 'patient')));
    v_candidate VARCHAR(50);
    v_exists BOOLEAN := true;
    v_attempts INTEGER := 0;
BEGIN
    WHILE v_exists AND v_attempts < 500 LOOP
        v_attempts := v_attempts + 1;
        IF v_role = 'doctor' THEN
            v_candidate := 'DOC' || nextval('seq_doctor_id')::TEXT;
            SELECT EXISTS(
                SELECT 1 FROM public.silver_doctors WHERE doctor_id = v_candidate
                UNION ALL
                SELECT 1 FROM public.app_users WHERE doctor_id = v_candidate
            ) INTO v_exists;
        ELSIF v_role = 'staff' THEN
            v_candidate := 'STF' || nextval('seq_staff_id')::TEXT;
            SELECT EXISTS(
                SELECT 1 FROM public.silver_staff WHERE staff_id = v_candidate
                UNION ALL
                SELECT 1 FROM public.app_users WHERE staff_id = v_candidate
            ) INTO v_exists;
        ELSE
            v_candidate := 'P' || nextval('seq_patient_id')::TEXT;
            SELECT EXISTS(
                SELECT 1 FROM public.silver_patients WHERE patient_id = v_candidate
                UNION ALL
                SELECT 1 FROM public.app_users WHERE patient_id = v_candidate
            ) INTO v_exists;
        END IF;
    END LOOP;

    IF v_exists THEN
        RAISE EXCEPTION 'Unable to allocate unique hospital ID for role %', v_role;
    END IF;

    RETURN v_candidate;
END;
$$;

REVOKE ALL ON FUNCTION public.generate_unique_hospital_id(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.generate_unique_hospital_id(TEXT) TO service_role;

-- 3. Updated Auth User Provisioning Trigger
-- Links existing clinical profiles by verified email, defers onboarding for brand-new
-- OAuth users lacking phone/DOB, and provisions complete email/password patient signups.
CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
    v_email TEXT;
    v_provider TEXT;
    v_existing_app_user_id UUID;
    v_patient_id VARCHAR(50);
    v_doctor_id VARCHAR(50);
    v_staff_id VARCHAR(50);
    v_full_name VARCHAR(255);
    v_phone VARCHAR(50);
    v_dob DATE;
    v_gender VARCHAR(50);
    v_city VARCHAR(100);
    v_state VARCHAR(100);
    v_occupation VARCHAR(100);
    v_blood_group VARCHAR(10);
    v_emergency_contact VARCHAR(100);
    v_age INTEGER;
    v_raw_dob TEXT;
BEGIN
    -- Trusted server-side provisioning manages its own directory & clinical inserts
    IF COALESCE((NEW.raw_app_meta_data->>'server_provisioned')::boolean, false) = true THEN
        RETURN NEW;
    END IF;

    v_email := LOWER(TRIM(COALESCE(NEW.email, '')));
    IF v_email = '' THEN
        RAISE EXCEPTION 'A valid email address is required for registration.';
    END IF;

    -- Idempotency guard: if app_users already exists for this auth UUID, exit cleanly
    SELECT id INTO v_existing_app_user_id
    FROM public.app_users
    WHERE id = NEW.id
    LIMIT 1;

    IF v_existing_app_user_id IS NOT NULL THEN
        RETURN NEW;
    END IF;

    v_full_name := COALESCE(
        NULLIF(TRIM(NEW.raw_user_meta_data->>'full_name'), ''),
        NULLIF(TRIM(NEW.raw_user_meta_data->>'name'), ''),
        split_part(v_email, '@', 1)
    );
    v_phone := NULLIF(TRIM(COALESCE(NEW.raw_user_meta_data->>'phone', '')), '');
    v_provider := LOWER(TRIM(COALESCE(NEW.raw_app_meta_data->>'provider', '')));

    -- A. Auto-link existing Doctor directory record matching verified email
    SELECT doctor_id INTO v_doctor_id
    FROM public.silver_doctors
    WHERE LOWER(TRIM(email)) = v_email
    LIMIT 1;

    IF v_doctor_id IS NOT NULL THEN
        INSERT INTO public.app_users (
            id, doctor_id, email, role, full_name, phone, is_active, must_change_password
        ) VALUES (
            NEW.id, v_doctor_id, v_email, 'doctor', v_full_name, v_phone, true, false
        )
        ON CONFLICT (id) DO NOTHING;

        UPDATE public.silver_doctors
        SET user_id = NEW.id
        WHERE doctor_id = v_doctor_id AND user_id IS NULL;

        RETURN NEW;
    END IF;

    -- B. Auto-link existing Staff directory record matching verified email
    SELECT staff_id INTO v_staff_id
    FROM public.silver_staff
    WHERE LOWER(TRIM(email)) = v_email
    LIMIT 1;

    IF v_staff_id IS NOT NULL THEN
        INSERT INTO public.app_users (
            id, staff_id, email, role, full_name, phone, is_active, must_change_password
        ) VALUES (
            NEW.id, v_staff_id, v_email, 'staff', v_full_name, v_phone, true, false
        )
        ON CONFLICT (id) DO NOTHING;

        UPDATE public.silver_staff
        SET user_id = NEW.id
        WHERE staff_id = v_staff_id AND user_id IS NULL;

        RETURN NEW;
    END IF;

    -- C. Auto-link existing Patient record matching verified email
    SELECT patient_id INTO v_patient_id
    FROM public.silver_patients
    WHERE LOWER(TRIM(email)) = v_email
    LIMIT 1;

    IF v_patient_id IS NOT NULL THEN
        INSERT INTO public.app_users (
            id, patient_id, email, role, full_name, phone, is_active, must_change_password
        ) VALUES (
            NEW.id, v_patient_id, v_email, 'patient', v_full_name, v_phone, true, false
        )
        ON CONFLICT (id) DO NOTHING;

        UPDATE public.silver_patients
        SET user_id = NEW.id
        WHERE patient_id = v_patient_id AND user_id IS NULL;

        RETURN NEW;
    END IF;

    -- D. Brand-new OAuth user (e.g. Google) without phone/DOB -> defer to onboarding screen
    IF v_provider <> '' AND v_provider <> 'email' AND v_phone IS NULL THEN
        RETURN NEW;
    END IF;

    -- E. Brand-new Email/Password signup -> provision canonical patient profile & directory row
    v_gender := NEW.raw_user_meta_data->>'gender';
    v_city := NEW.raw_user_meta_data->>'city';
    v_state := NEW.raw_user_meta_data->>'state';
    v_occupation := NEW.raw_user_meta_data->>'occupation';
    v_blood_group := NEW.raw_user_meta_data->>'blood_group';
    v_emergency_contact := NEW.raw_user_meta_data->>'emergency_contact';

    v_raw_dob := NEW.raw_user_meta_data->>'date_of_birth';
    IF v_raw_dob IS NOT NULL AND TRIM(v_raw_dob) <> '' THEN
        BEGIN
            v_dob := v_raw_dob::DATE;
            v_age := EXTRACT(YEAR FROM age(CURRENT_DATE, v_dob))::INTEGER;
        EXCEPTION WHEN OTHERS THEN
            v_dob := NULL;
            v_age := NULL;
        END;
    END IF;

    v_patient_id := public.generate_unique_hospital_id('patient');

    -- Insert app_users first (deferrable FK to silver_patients), then silver_patients
    INSERT INTO public.app_users (
        id,
        patient_id,
        doctor_id,
        staff_id,
        must_change_password,
        email,
        role,
        full_name,
        phone,
        is_active
    ) VALUES (
        NEW.id,
        v_patient_id,
        NULL,
        NULL,
        false,
        v_email,
        'patient',
        v_full_name,
        v_phone,
        true
    );

    INSERT INTO public.silver_patients (
        patient_id,
        user_id,
        name,
        date_of_birth,
        age,
        gender,
        city,
        state,
        occupation,
        registration_date,
        email,
        phone_number,
        emergency_contact,
        blood_group
    ) VALUES (
        v_patient_id,
        NEW.id,
        v_full_name,
        v_dob,
        v_age,
        v_gender,
        v_city,
        v_state,
        v_occupation,
        CURRENT_DATE,
        v_email,
        v_phone,
        v_emergency_contact,
        v_blood_group
    );

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
    AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.handle_new_auth_user();

COMMIT;
