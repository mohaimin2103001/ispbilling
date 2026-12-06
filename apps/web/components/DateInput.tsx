"use client";
import { useEffect, useRef, useState, type CSSProperties } from "react";

interface DateInputProps {
  value?: string;
  defaultValue?: string;
  onChange?: (isoDate: string) => void;
  name?: string;
  required?: boolean;
  placeholder?: string;
  className?: string;
  style?: CSSProperties;
}

function isoToDmy(iso?: string): string {
  if (!iso) return "";
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return iso;
  return `${m[3]}/${m[2]}/${m[1]}`;
}

function dmyToIso(dmy: string): string | null {
  const m = dmy.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  const y = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * Displays DD/MM/YYYY (e.g. 29/11/2026) while storing/submitting YYYY-MM-DD.
 */
export function DateInput({
  value,
  defaultValue,
  onChange,
  name,
  required,
  placeholder = "DD/MM/YYYY",
  className,
  style,
}: DateInputProps) {
  const isControlled = value !== undefined;
  const [iso, setIso] = useState<string>(value ?? defaultValue ?? "");
  const [text, setText] = useState<string>(isoToDmy(value ?? defaultValue ?? ""));
  const pickerRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isControlled) {
      setIso(value ?? "");
      setText(isoToDmy(value ?? ""));
    }
  }, [value, isControlled]);

  const handleTextChange = (raw: string) => {
    setText(raw);
    if (!raw.trim()) {
      setIso("");
      onChange?.("");
      return;
    }
    const parsed = dmyToIso(raw);
    if (parsed) {
      setIso(parsed);
      onChange?.(parsed);
    }
  };

  const handlePickerChange = (newIso: string) => {
    setIso(newIso);
    setText(isoToDmy(newIso));
    onChange?.(newIso);
  };

  return (
    <div style={{ position: "relative", display: "flex", alignItems: "center", width: "100%" }}>
      {name && <input type="hidden" name={name} value={iso} />}
      <input
        type="text"
        inputMode="numeric"
        required={required}
        value={text}
        placeholder={placeholder}
        className={className}
        style={{ width: "100%", paddingRight: 34, ...style }}
        onChange={(e) => handleTextChange(e.target.value)}
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label="Pick date"
        onClick={() => pickerRef.current?.showPicker?.()}
        style={{
          position: "absolute",
          right: 6,
          background: "none",
          border: 0,
          cursor: "pointer",
          padding: "2px 4px",
          fontSize: 15,
          lineHeight: 1,
          color: "var(--muted)",
        }}
      >
        📅
      </button>
      <input
        ref={pickerRef}
        type="date"
        tabIndex={-1}
        value={iso}
        onChange={(e) => handlePickerChange(e.target.value)}
        style={{
          position: "absolute",
          opacity: 0,
          pointerEvents: "none",
          width: 1,
          height: 1,
          right: 6,
        }}
      />
    </div>
  );
}
