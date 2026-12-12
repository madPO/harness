import { useId, type ComponentProps } from "react";
import { Content, ItemIndicator, Label, Portal, RadioGroup, RadioItem, Root, Trigger } from "@radix-ui/react-dropdown-menu";
import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";

type Choice<Value extends string> = {
  value: Value;
  label: string;
  displayLabel?: string;
  icon?: ComponentProps<typeof Icon>["name"];
  disabled?: boolean;
  reason?: string | null;
};

interface ReviewPickerProps<Value extends string> {
  label: string;
  icon: ComponentProps<typeof Icon>["name"];
  value: Value;
  placeholder: string;
  choices: readonly Choice<Value>[];
  disabled?: boolean;
  loading?: boolean;
  menuTitle?: string;
  status?: string | null;
  onValueChange: (value: Value) => void;
}

// A focused adaptation of BB desktop-v0.52.0's dropdown-menu recipe.
// The host supplies Radix and icons; selection and async state belong to the panel.
export function ReviewPicker<Value extends string>({ label, icon, value, placeholder, choices, disabled, loading, menuTitle, status, onValueChange }: ReviewPickerProps<Value>) {
  const labelId = useId();
  const selected = choices.find((choice) => choice.value === value);
  return <Root>
    <Trigger className="hr-picker-trigger" aria-label={label} disabled={disabled} aria-busy={loading || undefined} title={selected?.label ?? placeholder}>
      <Icon name={selected?.icon ?? icon} fallback={icon} className="hr-picker-icon" aria-hidden="true" />
      <span className="hr-picker-value">{selected?.displayLabel ?? selected?.label ?? placeholder}</span>
      <Icon name="ChevronDown" className="hr-picker-icon hr-picker-chevron" aria-hidden="true" />
    </Trigger>
    <Portal>
      <div data-bb-plugin="hand-review">
        <Content data-bb-plugin="hand-review" data-bb-plugin-root="" data-bb-portaled-overlay="" className="hr-picker-menu" align="start" sideOffset={4} collisionPadding={8} aria-labelledby={labelId}>
          <Label id={labelId} className="hr-picker-label">{menuTitle ?? label}</Label>
          <RadioGroup value={value} onValueChange={(next) => {
            const choice = choices.find((candidate) => candidate.value === next);
            if (choice) onValueChange(choice.value);
          }}>
            {choices.map((choice) => <RadioItem key={choice.value} value={choice.value} disabled={choice.disabled} textValue={choice.label} className="hr-picker-item">
              <Icon name={choice.icon ?? icon} fallback={icon} className="hr-picker-icon" aria-hidden="true" />
              <span className="hr-picker-item-copy"><span>{choice.label}</span>{choice.reason && <span className="hr-picker-reason">{choice.reason}</span>}</span>
              <ItemIndicator className="hr-picker-check"><Icon name="Check" className="hr-picker-icon" aria-hidden="true" /></ItemIndicator>
            </RadioItem>)}
          </RadioGroup>
          {status && <div role="status" className="hr-picker-status">{status}</div>}
        </Content>
      </div>
    </Portal>
  </Root>;
}
