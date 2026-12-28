import { Button } from "@aqt/ui/components/button";
import { Input } from "@aqt/ui/components/input";
import { NativeSelect, NativeSelectOption } from "@aqt/ui/components/native-select";
import { RotateCcw } from "lucide-react";
import { useState } from "react";

import { LIGHT_COLORS, THEME_DEFAULTS, type ThemeValue } from "../museum/theme";
import { FormField } from "./form-field";

const themeKeys = Object.keys(THEME_DEFAULTS) as (keyof ThemeValue)[];

function sameTheme(a: ThemeValue, b: ThemeValue) {
  return themeKeys.every((key) => a[key] === b[key]);
}

export function GalleryThemePanel({
  theme,
  disabled,
  onSave,
}: {
  theme: ThemeValue | null;
  disabled: boolean;
  onSave: (theme: ThemeValue) => void | Promise<void>;
}) {
  const saved = { ...THEME_DEFAULTS, ...theme };
  const [draft, setDraft] = useState<Required<ThemeValue>>(saved);
  const set = (patch: ThemeValue) => setDraft({ ...draft, ...patch });

  return (
    <div className="flex flex-col gap-5 rounded-2xl bg-card p-5 sm:flex-row">
      <div
        className="relative aspect-[3/4] w-full shrink-0 overflow-hidden rounded-xl sm:aspect-auto sm:w-32"
        style={{
          background: `linear-gradient(180deg, ${draft.wallColor} 0%, ${draft.accentWallColor} 55%, ${draft.floorColor} 55%)`,
        }}
      >
        <span
          className="absolute top-2 left-1/2 h-1.5 w-12 -translate-x-1/2 rounded-full opacity-95"
          style={{ background: LIGHT_COLORS[draft.lightTemperature] }}
        />
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-4">
        <div className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
          <ColorField
            label="Wall color"
            value={draft.wallColor}
            onChange={(wallColor) => set({ wallColor })}
          />
          <ColorField
            label="Accent wall"
            value={draft.accentWallColor}
            onChange={(accentWallColor) => set({ accentWallColor })}
          />
          <ColorField
            label="Floor color"
            value={draft.floorColor}
            onChange={(floorColor) => set({ floorColor })}
          />
          <FormField
            id="theme-floor"
            label={`Floor finish: ${
              draft.floorRoughness <= 0.33
                ? "polished"
                : draft.floorRoughness >= 0.7
                  ? "matte"
                  : "satin"
            }`}
          >
            <input
              id="theme-floor"
              type="range"
              min={0}
              max={1}
              step={0.02}
              value={draft.floorRoughness}
              onChange={(e) => set({ floorRoughness: e.target.valueAsNumber })}
              className="w-full accent-foreground"
            />
          </FormField>
          <FormField id="theme-ambient" label={`Ambient ${draft.ambientIntensity.toFixed(2)}×`}>
            <input
              id="theme-ambient"
              type="range"
              min={0}
              max={3}
              step={0.05}
              value={draft.ambientIntensity}
              onChange={(e) => set({ ambientIntensity: e.target.valueAsNumber })}
              className="w-full accent-foreground"
            />
          </FormField>
          <FormField id="theme-light" label="Light temperature">
            <NativeSelect
              id="theme-light"
              className="w-full"
              value={draft.lightTemperature}
              onChange={(e) =>
                set({ lightTemperature: e.target.value as ThemeValue["lightTemperature"] })
              }
            >
              <NativeSelectOption value="warm">Warm</NativeSelectOption>
              <NativeSelectOption value="neutral">Neutral</NativeSelectOption>
              <NativeSelectOption value="cool">Cool</NativeSelectOption>
            </NativeSelect>
          </FormField>
        </div>

        <div className="flex justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled || sameTheme(draft, THEME_DEFAULTS)}
            onClick={() => setDraft(THEME_DEFAULTS)}
          >
            <RotateCcw data-icon="inline-start" />
            Reset to defaults
          </Button>
          <Button
            size="sm"
            disabled={disabled || sameTheme(draft, saved)}
            onClick={() => onSave(draft)}
          >
            Save theme
          </Button>
        </div>
      </div>
    </div>
  );
}

/** A native color picker and a hex field for the same value. The field keeps
 * its own text while focused, so partial typing works; only a complete 6-digit
 * hex is passed on. */
function ColorField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <FormField label={label}>
      <div className="flex items-center gap-2">
        <input
          type="color"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          aria-label={`${label} picker`}
          className="size-9 shrink-0 cursor-pointer rounded-lg border border-input bg-transparent p-1"
        />
        <Input
          type="text"
          value={typed ?? value}
          aria-label={`${label} hex`}
          spellCheck={false}
          className="min-w-0 flex-1 font-mono uppercase"
          onChange={(e) => {
            setTyped(e.target.value);
            if (/^#[0-9a-f]{6}$/i.test(e.target.value)) onChange(e.target.value);
          }}
          onBlur={() => setTyped(null)}
        />
      </div>
    </FormField>
  );
}
