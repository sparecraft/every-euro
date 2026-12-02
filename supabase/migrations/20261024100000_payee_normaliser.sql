-- The payee normaliser (docs/bank-sync.md §5 "Payee identity (2026-10-24)"; data-model.md §4 rows
-- payee_key and payee_display). One cleaning for bank sync, the CSV path, the YNAB aliases and a
-- payee's own name, so that all of them meet on one key.
--
-- * private.payee_tokens(raw, source): the words that name the payee, as the text wrote them:
--   whitespace collapsed; each bank's decorations dropped from the front (AIB VDP-, VDC-, VDA-,
--   D/D; PTSB POS, CNC, DD and, in PTSB's own text only, ATM; Bank of Ireland POS with or
--   without its date, 365 ONLINE, D/D; Revolut "Payment to/from", "Transfer to/from", "To",
--   "From"; anyone's CARD PAYMENT TO, CONTACTLESS, SEPA DD/CT, DIRECT DEBIT, STANDING ORDER);
--   card markers (CARD 1234, *1234, XXXX1234), reference tokens (REF, TXN, ID, AUTH … followed
--   by a code with a digit), dates in the common formats and times; runs of four or more
--   digits and words still holding four digits; LTD, LIMITED and PLC; and at the end
--   (private.payee_strip_tail) place and country words (DUBLIN, DUBLIN 2, D02, CORK, GALWAY,
--   LIMERICK, IE, IRL, IRELAND, GB, GBR) unless they belong to the name (BANK OF IRELAND,
--   ELECTRIC IRELAND), plain numbers, a month on its own and dangling connectors. Nothing left:
--   the text's own words. p_source is a bank ('aib', 'boi', 'ptsb', 'revolut': that bank's
--   decorations) or anything else ('enable_banking', 'csv', 'ynab', 'app', null: every bank's
--   but PTSB's ATM), so a payee's name and every path's text are cleaned alike.
-- * private.payee_key(raw, source): those words upper-cased, accents folded by translate() (the
--   unaccent extension is not in PGlite), apostrophes dropped, & as AND, every other mark a
--   space, the end stripped once more (AMAZON.IE is AMAZON). What payees and aliases are matched
--   on; never shown.
-- * private.payee_display(raw, source): the same words, readable: text in capitals becomes
--   title case, brands as they write themselves (SuperValu, Lidl, IKEA, Eir, McDonald's),
--   acronyms kept; mixed-case text stays as typed. A new payee's name.
--
-- public.normalise_payee() stays as it was: pending keys (bank-sync.md §4 step 4) are built from
-- it, and a changed name would make a booked row miss its pending twin.

-- The end of a payee's words: place and country words (DUBLIN 2, D02, CORK, IE, IRELAND …) unless
-- they belong to the name, plain numbers (store and transfer numbers), a month on its own (the
-- period of a salary or a rent: PAYROLL MAR) and dangling connectors go, while more than one word
-- is left.
create function private.payee_strip_tail(p_words text[]) returns text[]
language plpgsql immutable parallel safe set search_path = '' as $$
declare
  v text[] := coalesce(p_words, '{}');
  v_n int;
  v_last text;
  v_before text;
  v_all text;
  c_places constant text[] := array['DUBLIN', 'CORK', 'GALWAY', 'LIMERICK', 'IE', 'IRL', 'IRELAND', 'GB', 'GBR'];
  -- a place word that is part of the name
  c_keep constant text[] := array['ELECTRIC IRELAND', 'GAS NETWORKS IRELAND', 'UNIVERSITY COLLEGE CORK',
                                  'UNIVERSITY COLLEGE DUBLIN', 'TRINITY COLLEGE DUBLIN', 'TECHNOLOGICAL UNIVERSITY DUBLIN',
                                  'SPORT IRELAND', 'TOURISM IRELAND', 'VISIT DUBLIN'];
  c_connectors constant text[] := array['TO', 'AT', 'ON', 'BY', 'IN', 'FOR', 'OF', 'AND', '&', 'REF', 'CARD', 'NO', '-'];
  c_months constant text := '^(JAN(UARY)?|FEB(RUARY)?|MAR(CH)?|APR(IL)?|MAY|JUNE?|JULY?|AUG(UST)?|SEPT?(EMBER)?|OCT(OBER)?|NOV(EMBER)?|DEC(EMBER)?)$';
begin
  loop
    v_n := coalesce(array_length(v, 1), 0);
    exit when v_n <= 1;
    v_last := upper(v[v_n]);
    v_before := upper(v[v_n - 1]);
    v_all := upper(array_to_string(v, ' '));
    if v_last ~ '^[0-9]+$' or v_last = any(c_connectors) or v_last ~ '^D[0-9]{1,2}W?$' or v_last ~ c_months then
      v := v[1:v_n - 1];
    elsif v_last = any(c_places) and v_before not in ('OF', 'AND', '&', 'DE')
          and not exists (select 1 from unnest(c_keep) k where v_all = k or v_all like '% ' || k) then
      v := v[1:v_n - 1];
    else
      exit;
    end if;
  end loop;
  return v;
end $$;
comment on function private.payee_strip_tail(text[]) is
  'A payee''s words without trailing places and countries (unless part of the name, as in BANK OF IRELAND), plain numbers, a month on its own and dangling connectors, while more than one word is left (bank-sync.md §5 "Payee identity").';

create function private.payee_tokens(p_raw text, p_source text default null) returns text[]
language plpgsql immutable parallel safe set search_path = '' as $$
declare
  v text := btrim(regexp_replace(coalesce(p_raw, ''), '[[:space:]]+', ' ', 'g'));
  v_src text := lower(btrim(coalesce(p_source, '')));
  v_all boolean;
  v_prev text;
  v_words text[];
  v_kept text[] := '{}';
  w text;
  c_months constant text := '(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sep(t(ember)?)?|oct(ober)?|nov(ember)?|dec(ember)?)';
begin
  if v = '' then
    return '{}';
  end if;
  v_all := v_src not in ('aib', 'boi', 'ptsb', 'revolut');

  -- 1. what the banks put in front, repeatedly
  loop
    v_prev := v;
    v := regexp_replace(v, '^(card payment( to)?|contactless( payment)?|sepa( (dd|ct|direct debit|credit transfer))?|direct debit( to)?|standing order( to)?)( |$)', '', 'i');
    if v_all or v_src = 'aib' then
      v := regexp_replace(v, '^(vdp|vdc|vda)-\s*', '', 'i');
      v := regexp_replace(v, '^d/d( |$)', '', 'i');
    end if;
    if v_all or v_src = 'boi' then
      v := regexp_replace(v, '^pos ?[0-9]{1,2} ?' || c_months || '\M ?', '', 'i');
      v := regexp_replace(v, '^(pos|365 online|d/d)( |$)', '', 'i');
    end if;
    if v_all or v_src = 'ptsb' then
      v := regexp_replace(v, '^(pos|cnc|dd)( |$)', '', 'i');
    end if;
    if v_src = 'ptsb' then
      -- PTSB's ATM marker, for PTSB's text only: elsewhere "ATM" is what the row is (Revolut's
      -- "ATM Synthetic Street"), and a cash withdrawal named after a street says less
      v := regexp_replace(v, '^atm( |$)', '', 'i');
    end if;
    if v_all or v_src = 'revolut' then
      v := regexp_replace(v, '^((payment|transfer) )?(to|from) (?=\S)', '', 'i');
    end if;
    v := btrim(v);
    exit when v = v_prev or v = '';
  end loop;

  -- 2. card markers, references, dates and times, anywhere
  v := regexp_replace(v, '\m(card|crd)\M ?((no\.?|number|ending( in)?) ?)?[x*]* ?[0-9]{4}\M', ' ', 'gi');
  v := regexp_replace(v, '[x*]{2,} ?[0-9]{2,}\M', ' ', 'gi');
  v := regexp_replace(v, '\*+ ?[0-9]{2,}\M', ' ', 'g');
  v := regexp_replace(v, '\m(ref(erence)?|txn|trx|trans|tran|id|auth|rrn)\M[ .:#-]*((no|nr)\.? ?)?[a-z0-9/-]*[0-9][a-z0-9/-]*', ' ', 'gi');
  v := regexp_replace(v, '\m[0-9]{4}-[0-9]{2}-[0-9]{2}([t ][0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]+)?)?z?)?\M', ' ', 'gi');
  v := regexp_replace(v, '\m[0-9]{1,2}[/.-][0-9]{1,2}[/.-]([0-9]{4}|[0-9]{2})\M', ' ', 'g');
  v := regexp_replace(v, '\m[0-9]{1,2}[/.][0-9]{1,2}\M', ' ', 'g');
  v := regexp_replace(v, '\m[0-9]{1,2}(st|nd|rd|th)? ?' || c_months || '\M\.?( ?([0-9]{4}|[0-9]{2})\M)?', ' ', 'gi');
  v := regexp_replace(v, '\m' || c_months || '\M\.? ?[0-9]{1,2}(st|nd|rd|th)?\M(,? ?[0-9]{4}\M)?', ' ', 'gi');
  v := regexp_replace(v, '\m[0-9]{1,2}:[0-9]{2}(:[0-9]{2})?\M', ' ', 'g');

  -- 3. words: * # | , ; separate them; long numbers and codes go, and so do LTD, LIMITED, PLC
  v_words := regexp_split_to_array(btrim(regexp_replace(regexp_replace(v, '[*#|,;]', ' ', 'g'), ' +', ' ', 'g')), ' ');
  foreach w in array v_words loop
    w := regexp_replace(w, '^[-.:/"''()]+|[-.:/"''()]+$', '', 'g');
    w := regexp_replace(w, '[0-9]{4,}', '', 'g');
    w := regexp_replace(w, '^[-.:/"''()]+|[-.:/"''()]+$', '', 'g');
    continue when w = '' or w !~ '[[:alnum:]&]';
    continue when length(regexp_replace(w, '[^0-9]', '', 'g')) >= 4;
    continue when upper(w) in ('LTD', 'LIMITED', 'PLC');
    v_kept := v_kept || w;
  end loop;

  -- 4. at the end: places and countries (DUBLIN 2, D02), plain numbers, dangling connectors
  v_kept := private.payee_strip_tail(v_kept);

  if coalesce(array_length(v_kept, 1), 0) = 0 then
    -- nothing but decorations, references and dates: the text's own words
    return regexp_split_to_array(btrim(regexp_replace(coalesce(p_raw, ''), '[[:space:]]+', ' ', 'g')), ' ');
  end if;
  return v_kept;
end $$;
comment on function private.payee_tokens(text, text) is
  'The words of a bank''s payee text that name the payee (bank-sync.md §5 "Payee identity"): bank decorations, card markers, references, dates, long numbers, LTD/LIMITED/PLC and trailing places dropped. p_source: a bank (aib, boi, ptsb, revolut) for its decorations only, anything else for every bank''s (PTSB''s ATM marker only for ptsb).';

create function private.payee_fold(p_text text) returns text
language sql immutable parallel safe set search_path = '' as $$
  select replace(replace(replace(replace(replace(replace(replace(
           translate(coalesce(p_text, ''),
                     'ÀÁÂÃÄÅàáâãäåÇçÈÉÊËèéêëÌÍÎÏìíîïÑñÒÓÔÕÖØòóôõöøÙÚÛÜùúûüÝýÿŠšŽžĆćČčĐđŁłŃńŚśŹźŻżŐőŰű',
                     'AAAAAAaaaaaaCcEEEEeeeeIIIIiiiiNnOOOOOOooooooUUUUuuuuYyySsZzCcCcDdLlNnSsZzZzOoUu'),
           'ß', 'ss'), 'Æ', 'AE'), 'æ', 'ae'), 'Œ', 'OE'), 'œ', 'oe'), '’', ''''), '‘', '''') $$;
comment on function private.payee_fold(text) is
  'Accents folded to plain letters by translate() (bank-sync.md §5 "Payee identity"): the unaccent extension is not in PGlite.';

create function private.payee_key(p_raw text, p_source text default null) returns text
language plpgsql immutable parallel safe set search_path = '' as $$
declare
  v text;
begin
  v := upper(private.payee_fold(array_to_string(private.payee_tokens(p_raw, p_source), ' ')));
  v := replace(v, '''', '');
  v := replace(v, '&', ' AND ');
  v := btrim(regexp_replace(v, '[^A-Z0-9]+', ' ', 'g'));
  if v = '' then
    return null;
  end if;
  -- a place the marks hid (AMAZON.IE is AMAZON IE): the end once more
  return array_to_string(private.payee_strip_tail(string_to_array(v, ' ')), ' ');
end $$;
comment on function private.payee_key(text, text) is
  'The key a payee text is matched on (bank-sync.md §5 "Payee identity"): payee_tokens upper-cased, accents folded, apostrophes dropped, & as AND, other marks as spaces, the end stripped once more. Null for empty text.';

create function private.payee_display(p_raw text, p_source text default null) returns text
language plpgsql immutable parallel safe set search_path = '' as $$
declare
  v_words text[] := private.payee_tokens(p_raw, p_source);
  v_out text[] := '{}';
  v_caps boolean;
  v_bare text;
  w text;
  i int := 0;
  -- brands as they write themselves, by their letters and digits in capitals
  c_brand_keys constant text[] := array['SUPERVALU', 'LIDL', 'ALDI', 'IKEA', 'EIR', 'MCDONALDS', 'EBAY', 'PAYPAL', 'YOUTUBE',
                                        'LINKEDIN', 'EASYJET', 'FREENOW', 'ITUNES', 'DOORDASH', 'SSE', 'TFI', 'VHI'];
  c_brands constant text[] := array['SuperValu', 'Lidl', 'Aldi', 'IKEA', 'Eir', 'McDonald''s', 'eBay', 'PayPal', 'YouTube',
                                    'LinkedIn', 'easyJet', 'FreeNow', 'iTunes', 'DoorDash', 'SSE', 'TFI', 'VHI'];
  -- kept in capitals although they have vowels
  c_acronyms constant text[] := array['AIB', 'BOI', 'ESB', 'HSE', 'RTE', 'UCD', 'DCU', 'TCD', 'NUI', 'NUIG', 'ATM', 'AA',
                                      'EU', 'UK', 'USA', 'AXA', 'ASOS', 'UPS', 'NCT', 'GAA', 'RSA', 'KBC', 'PTSB'];
  -- title-cased although they have no vowels
  c_words constant text[] := array['LTD', 'ST', 'MR', 'MRS', 'MS', 'DR', 'RD', 'PLC', 'CTR', 'CTRE', 'BRS', 'SQ'];
  -- lower case after the first word
  c_small constant text[] := array['of', 'and', 'the', 'to', 'by', 'for', 'in', 'on', 'at', 'a', 'an', 'de', 'la', 'du'];
begin
  if coalesce(array_length(v_words, 1), 0) = 0 or array_to_string(v_words, '') = '' then
    return null;
  end if;
  -- capitals throughout: the bank's; any lower case: written by a person, kept as typed
  v_caps := array_to_string(v_words, ' ') !~ '[a-z]';
  foreach w in array v_words loop
    i := i + 1;
    v_bare := upper(regexp_replace(private.payee_fold(w), '[^A-Za-z0-9]', '', 'g'));
    if v_bare = any(c_brand_keys) then
      w := c_brands[array_position(c_brand_keys, v_bare)];
    elsif v_caps and w ~ '[A-Z]' then
      if w = any(c_acronyms)
         or (w ~ '^[A-Z0-9&]+$' and w !~ '[AEIOUY]' and length(w) <= 5 and not w = any(c_words)) then
        null;
      elsif i > 1 and lower(w) = any(c_small) then
        w := lower(w);
      else
        w := regexp_replace(initcap(w), '''S\M', '''s', 'g');
        if w ~ '^Mc[a-z]' then  -- McCabes
          w := 'Mc' || upper(substr(w, 3, 1)) || substr(w, 4);
        end if;
        if w ~ '\.' then  -- a domain: Amazon.Ie → Amazon.ie
          w := split_part(w, '.', 1) || lower(substr(w, length(split_part(w, '.', 1)) + 1));
        end if;
      end if;
    end if;
    v_out := v_out || w;
  end loop;
  return array_to_string(v_out, ' ');
end $$;
comment on function private.payee_display(text, text) is
  'A new payee''s name from a bank''s payee text (bank-sync.md §5 "Payee identity"): the words of payee_tokens, capitals in title case with brands as they write themselves (SuperValu, Lidl, IKEA, Eir) and acronyms kept; mixed case as typed. Null for empty text.';

revoke all on function private.payee_strip_tail(text[]), private.payee_tokens(text, text), private.payee_fold(text),
  private.payee_key(text, text), private.payee_display(text, text) from public;
