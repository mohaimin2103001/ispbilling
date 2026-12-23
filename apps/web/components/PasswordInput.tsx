"use client";
import { useState, type InputHTMLAttributes } from "react";
import { Icon } from "./Icon";

export function PasswordInput({
  style,
  autoComplete = "new-password",
  ...props
}: InputHTMLAttributes<HTMLInputElement>) {
  const [show, setShow] = useState(false);
  return (
    <div style={{ position: "relative", display: "flex", alignItems: "center", width: "100%" }}>
      <input
        {...props}
        type={show ? "text" : "password"}
        autoComplete={autoComplete}
        style={{ width: "100%", paddingRight: 36, ...style }}
      />
      <button
        type="button"
        aria-label={show ? "Hide password" : "Show password"}
        onClick={() => setShow((v) => !v)}
        style={{
          position: "absolute",
          right: 8,
          background: "transparent",
          border: 0,
          cursor: "pointer",
          padding: 2,
          fontSize: 15,
          lineHeight: 1,
          color: "var(--muted)",
        }}
      >
        <Icon name={show ? "eyeOff" : "eye"} />
      </button>
    </div>
  );
}
