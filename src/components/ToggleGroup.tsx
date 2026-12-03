import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

export interface ToggleOption<T extends string> {
  value: T;
  label: ReactNode;
}

interface ToggleGroupProps<T extends string> {
  options: ToggleOption<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  disabled?: boolean;
}

/**
 * Segmented control in the AdwToggleGroup style. The highlight slides to the
 * active option; columns are equal width, so one ResizeObserver on the group
 * is enough to keep the highlight aligned when labels or the window change.
 */
export function ToggleGroup<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  disabled = false,
}: ToggleGroupProps<T>) {
  const groupRef = useRef<HTMLDivElement | null>(null);
  const [knob, setKnob] = useState<{ x: number; w: number } | null>(null);

  useLayoutEffect(() => {
    const group = groupRef.current;
    if (!group) return;

    const measure = () => {
      const active = group.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
      if (!active) {
        setKnob(null);
        return;
      }
      setKnob({ x: active.offsetLeft, w: active.offsetWidth });
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(group);
    return () => observer.disconnect();
  }, [value]);

  return (
    <div ref={groupRef} className="toggle-group" role="group" aria-label={ariaLabel}>
      {knob && (
        <span
          aria-hidden="true"
          className="toggle-knob"
          style={{ width: knob.w, transform: `translateX(${knob.x}px)` }}
        />
      )}
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          disabled={disabled}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
