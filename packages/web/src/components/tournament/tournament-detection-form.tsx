"use client";

import { useId, useState, type FormEvent } from "react";
import { REMOTE_DETECTION_DEFAULTS, isRemoteDetectionDefault, type RemoteDetectionDefault } from "@yugidraft/shared/remote";
import { Button } from "@/components/ui/button";

export const TOURNAMENT_DETECTION_LABELS: Record<RemoteDetectionDefault, string> = {
  tap: "Tap",
  auto: "Auto-detect",
  player: "Player's choice",
};

export function TournamentDetectionField({ value, onChange, disabled }: {
  value: RemoteDetectionDefault;
  onChange: (value: RemoteDetectionDefault) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return <div className="wide">
    <label htmlFor={id} className="label">Starting detection mode</label>
    <select id={id} className="input select" value={value} disabled={disabled} onChange={event => {
      if (isRemoteDetectionDefault(event.target.value)) onChange(event.target.value);
    }}>
      {REMOTE_DETECTION_DEFAULTS.map(mode => <option key={mode} value={mode}>{TOURNAMENT_DETECTION_LABELS[mode]}</option>)}
    </select>
  </div>;
}

export function TournamentDetectionForm({ slug, initial, onSaved }: {
  slug: string;
  initial: RemoteDetectionDefault;
  onSaved: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function save(event: FormEvent) {
    event.preventDefault();
    setError("");
    setSaving(true);
    try {
      const response = await fetch(`/api/tournaments/${slug}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ remoteDetectionDefault: value }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error ?? "Could not save the starting mode.");
      }
      onSaved();
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not save the starting mode.");
    } finally {
      setSaving(false);
    }
  }

  return <form onSubmit={save} className="space-y-3 rounded-xl border border-border bg-surface p-4">
    <TournamentDetectionField value={value} onChange={setValue} disabled={saving} />
    <p className="text-xs text-text-secondary">Applies to new tables in this tournament.</p>
    {error && <p role="alert" className="text-sm text-accent-cta">{error}</p>}
    <Button type="submit" size="sm" loading={saving} disabled={value === initial}>Save starting mode</Button>
  </form>;
}
