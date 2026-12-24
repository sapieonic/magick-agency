import { forwardRef, useState, type ComponentPropsWithoutRef } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import styles from './PasswordInput.module.css';

export type PasswordInputProps = Omit<ComponentPropsWithoutRef<'input'>, 'type'>;

export const PASSWORD_INPUT_COPY = {
  show: 'Show password',
  hide: 'Hide password',
} as const;

/**
 * A password field with an eye button that shows or hides what was typed. Everything but `type`
 * is the caller's and goes to the `<input>` (its `id`, `autoComplete`, the ref).
 *
 * Whether it is shown is kept here and nowhere else, so a field always starts hidden: on a page
 * load, and each time a dialog or a step mounts it again.
 *
 * The button's name says what a press does, so it carries no `aria-pressed` as well (a name that
 * changes and a pressed state would contradict each other). A mouse press leaves focus where it
 * was, so a person half way through typing carries on; from the keyboard the button is the next
 * Tab stop and keeps focus.
 *
 * Shown, the field is a text field to the browser, so spelling checks and automatic capitals are
 * switched off: some browsers send a text field's words to a spelling service.
 */
export const PasswordInput = forwardRef<HTMLInputElement, PasswordInputProps>(function PasswordInput(
  { className, disabled, ...rest },
  ref,
) {
  const [shown, setShown] = useState(false);
  const Icon = shown ? EyeOff : Eye;
  return (
    <div className={styles.wrap}>
      <input
        spellCheck={false}
        autoCapitalize="none"
        autoCorrect="off"
        {...rest}
        ref={ref}
        type={shown ? 'text' : 'password'}
        disabled={disabled}
        className={className ? `${styles.input} ${className}` : styles.input}
      />
      <button
        type="button"
        className={styles.toggle}
        aria-label={shown ? PASSWORD_INPUT_COPY.hide : PASSWORD_INPUT_COPY.show}
        aria-controls={rest.id}
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setShown((was) => !was)}
      >
        <Icon size={18} aria-hidden="true" />
      </button>
    </div>
  );
});
