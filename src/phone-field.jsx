import { useId, useLayoutEffect, useRef, useState } from "react";
import { PHONE_COUNTRIES, deletePhoneDigit, formatPhoneNational, phoneCaretPosition, phoneCountry, readPhoneInput } from "./phone-mask.js";

const countryOptions = PHONE_COUNTRIES.map((country) => country.id);
const formatCountry = (id) => {
  const country = phoneCountry(id);
  return `${country.flag} ${country.code}`;
};

export function PhoneField({ value, onChange, CountrySelect, label = "Телефон", required = true, onBlur }) {
  const inputId = useId();
  const inputRef = useRef(null);
  const caretRef = useRef(null);
  const [typedPrefix, setTypedPrefix] = useState("");
  const country = phoneCountry(!CountrySelect && !value.national ? undefined : value.country);
  const national = formatPhoneNational(value);
  const prefix = CountrySelect ? "" : `${country.code} `;
  const formatted = typedPrefix || (national ? prefix + national : "");

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (caretRef.current == null || document.activeElement !== input) return;
    const position = (national ? prefix.length : 0) + phoneCaretPosition(national, caretRef.current);
    input.setSelectionRange(position, position);
    caretRef.current = null;
  }, [value, national, prefix]);

  const update = (event) => {
    const input = event.currentTarget;
    if (!CountrySelect && input.value.startsWith("+") && PHONE_COUNTRIES.some((item) => item.code.startsWith(input.value))) {
      input.setCustomValidity("");
      setTypedPrefix(input.value);
      return;
    }
    const parsed = readPhoneInput(input.value, value.country);
    if (!parsed) {
      input.setCustomValidity("Введите номер Беларуси (+375) или России (+7) по маске.");
      return;
    }
    input.setCustomValidity("");
    setTypedPrefix("");
    const allDigits = input.value.replace(/\D/g, "").length;
    const before = input.value.slice(0, input.selectionStart ?? input.value.length).replace(/\D/g, "").length;
    caretRef.current = Math.max(0, before - (allDigits - parsed.national.length));
    onChange(parsed);
  };

  const removeDigit = (event) => {
    const input = event.currentTarget;
    if (typedPrefix || !["Backspace", "Delete"].includes(event.key) || input.selectionStart !== input.selectionEnd || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    input.setCustomValidity("");
    const caret = Math.max(0, (input.selectionStart ?? formatted.length) - prefix.length);
    const result = deletePhoneDigit(value, national, caret, event.key === "Backspace");
    caretRef.current = result.caretDigits;
    onChange({ ...result.phone });
  };

  const paste = (event) => {
    const text = event.clipboardData.getData("text");
    const digits = text.replace(/\D/g, "");
    if (!/^\s*(\+|00)/.test(text) && !/^(375\d{9}|[78]\d{10}|80\d{9})$/.test(digits)) return;
    event.preventDefault();
    const parsed = readPhoneInput(text, value.country);
    if (!parsed) {
      event.currentTarget.setCustomValidity("Введите номер Беларуси (+375) или России (+7) по маске.");
      event.currentTarget.reportValidity();
      return;
    }
    event.currentTarget.setCustomValidity("");
    setTypedPrefix("");
    caretRef.current = parsed.national.length;
    onChange(parsed);
  };

  const input = <input
    ref={inputRef}
    id={inputId}
    name="phone"
    type="tel"
    inputMode="tel"
    autoComplete={CountrySelect ? "tel-national" : "tel"}
    enterKeyHint="done"
    value={formatted}
    onChange={update}
    onFocus={() => {
      if (!CountrySelect && !formatted) setTypedPrefix(country.code);
    }}
    onBlur={(event) => {
      if (!CountrySelect) setTypedPrefix("");
      onBlur?.(event);
    }}
    onKeyDown={removeDigit}
    onPaste={paste}
    placeholder={prefix + country.placeholder}
    pattern={`(?:\\D*\\d){${country.length + (CountrySelect ? 0 : country.code.length - 1)}}\\D*`}
    title={CountrySelect ? `${country.name}: ${country.length} цифр без кода страны` : undefined}
    required={required}
  />;
  if (!CountrySelect) return <label>{label}{input}</label>;
  return (
    <div className="auth-field lead-phone-field">
      <label className="lead-phone-label" htmlFor={inputId}>{label}</label>
      <div className="lead-phone-control">
        <div className="lead-phone-country" onKeyDown={(event) => {
          if (event.key === "Escape" && event.currentTarget.querySelector(".custom-select.open")) event.stopPropagation();
        }}>
          <CountrySelect
            label="Страна телефона"
            value={country.id}
            options={countryOptions}
            formatOption={formatCountry}
            onChange={(id) => {
              inputRef.current.setCustomValidity("");
              caretRef.current = null;
              onChange({ country: id, national: "" });
            }}
          />
        </div>
        {input}
      </div>
    </div>
  );
}
