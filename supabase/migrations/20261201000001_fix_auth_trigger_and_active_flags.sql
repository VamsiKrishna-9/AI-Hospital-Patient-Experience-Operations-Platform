-- ============================================================================
-- MediAI Auth Trigger Hardening & Active Flag Preservation Migration
-- File: /supabase/migrations/20261201000001_fix_auth_trigger_and_active_flags.sql
-- Goal:
--   1. Preserve silver_doctors.is_active and silver_staff.is_active when auto-linking
--      existing clinical accounts during OAuth or email signup (never override pending
--      approval false flags with true).
--   2. Check both raw_app_meta_data and raw_user_meta_data for server_provisioned
--      so trusted backend provisioning via auth.admin.createUser skips redundant inserts.
--   3. Detect OAuth providers reliably across both raw_app_meta_data->>'provider' and
--      raw_app_meta_data->'providers' arrays so brand-new OAuth users defer cleanly
--      to GoogleOnboardingScreen.
--   4. Insert silver_patients (user_id = NULL) before app_users and link user_id afterward
--      so foreign-key constraints succeed regardless of DEFERRABLE configuration.
-- Execution Mode: Non-Destructive, Idempotent DDL
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
    v_email TEXT;
    v_provider TEXT;
    v_providers JSONB;
    v_is_oauth BOOLEAN := false;
    v_existing_app_user_id UUID;
    v_patient_id VARCHAR(50);
    v_doctor_id VARCHAR(50);
    v_doctor_active BOOLEAN;
    v_staff_id VARCHAR(50);
    v_staff_active BOOLEAN;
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
    -- Trusted server-side provisioning (/api/auth/common-register) manages its own relational inserts
    IF COALESCE((NEW.raw_app_meta_data->>'server_provisioned')::boolean, false) = true
       OR COALESCE((NEW.raw_user_meta_data->>'server_provisioned')::boolean, false) = true THEN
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
    v_providers := COALESCE(NEW.raw_app_meta_data->'providers', '[]'::jsonb);

    IF (v_provider <> '' AND v_provider <> 'email')
       OR (jsonb_typeof(v_providers) = 'array' AND NOT (v_providers ? 'email') AND jsonb_array_length(v_providers) > 0) THEN
        v_is_oauth := true;
    END IF;

    -- A. Auto-link existing Doctor directory record matching verified email (preserving is_active!)
    SELECT doctor_id, COALESCE(is_active, true)
    INTO v_doctor_id, v_doctor_active
    FROM public.silver_doctors
    WHERE LOWER(TRIM(email)) = v_email
    LIMIT 1;

    IF v_doctor_id IS NOT NULL THEN
        INSERT INTO public.app_users (
            id, doctor_id, email, role, full_name, phone, is_active, must_change_password
        ) VALUES (
            NEW.id, v_doctor_id, v_email, 'doctor', v_full_name, v_phone, v_doctor_active, false
        )
        ON CONFLICT (id) DO NOTHING;

        UPDATE public.silver_doctors
        SET user_id = NEW.id
        WHERE doctor_id = v_doctor_id AND user_id IS NULL;

        RETURN NEW;
    END IF;

    -- B. Auto-link existing Staff directory record matching verified email (preserving is_active!)
    SELECT staff_id, COALESCE(is_active, true)
    INTO v_staff_id, v_staff_active
    FROM public.silver_staff
    WHERE LOWER(TRIM(email)) = v_email
    LIMIT 1;

    IF v_staff_id IS NOT NULL THEN
        INSERT INTO public.app_users (
            id, staff_id, email, role, full_name, phone, is_active, must_change_password
        ) VALUES (
            NEW.id, v_staff_id, v_email, 'staff', v_full_name, v_phone, v_staff_active, false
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

    -- D. Brand-new OAuth user (e.g. Google) without phone/DOB -> defer to GoogleOnboardingScreen
    IF v_is_oauth AND v_phone IS NULL THEN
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
            IF v_age < 0 OR v_age > 130 THEN
                v_age := NULL;
            END IF;
        EXCEPTION WHEN OTHERS THEN
            v_dob := NULL;
            v_age := NULL;
        END;
    END IF;

    v_patient_id := public.generate_unique_hospital_id('patient');

    -- Step 1: Insert silver_patients with user_id = NULL (non-deferrable FK safe)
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
        NULL,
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

    -- Step 2: Insert app_users referencing silver_patients(patient_id)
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

    -- Step 3: Link silver_patients.user_id back to app_users(id)
    UPDATE public.silver_patients
    SET user_id = NEW.id
    WHERE patient_id = v_patient_id;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
    AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.handle_new_auth_user();

COMMIT;
