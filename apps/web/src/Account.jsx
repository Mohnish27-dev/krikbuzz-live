import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Eye, EyeOff, X } from 'lucide-react';
import { Brand } from './Art';
import { Notifications } from './Notifications';
import { forgetPush } from './usePush';
import { request } from './useMatch';

// The server's own rules (validateSignupInput and validateLoginInput in apps/api/src/http.js),
// said before a request is spent. The server still checks everything.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;
const FIELDS = ['name', 'email', 'password'];

function problems({ name, email, password }, signup) {
  const found = {};
  if (signup) {
    const clean = name.replace(/\s+/g, ' ').trim();
    if (!VISIBLE.test(clean)) found.name = 'Name is required';
    else if (clean.length > 80) found.name = 'Name must be at most 80 characters long';
  }
  if (!EMAIL.test(email.trim())) found.email = 'A valid email address is required';
  if (signup && password.length < 8) found.password = 'Password must be at least 8 characters long';
  else if (signup && password.length > 128)
    found.password = 'Password must be at most 128 characters long';
  else if (!password) found.password = 'Password is required';
  return found;
}

// A server answer, sorted into what belongs to a field and what belongs to the form.
function refusal(error) {
  if (!error.status)
    return { form: 'Could not reach the server. Check your connection and try again.' };
  if (error.status === 409) return { email: error.message };
  const fields = Object.entries(error.details ?? {}).filter(([name]) => FIELDS.includes(name));
  return fields.length ? Object.fromEntries(fields) : { form: error.message };
}

function useAccountForm(save) {
  const [signup, setSignup] = useState(false);
  const [values, setValues] = useState({ name: '', email: '', password: '' });
  const [submitted, setSubmitted] = useState(false);
  const [server, setServer] = useState({});
  const [busy, setBusy] = useState(false);
  const [bad, setBad] = useState(null);
  const form = useRef(null);
  const sending = useRef(false);
  const alive = useRef(true);
  const errors = submitted ? { ...problems(values, signup), ...server } : {};

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // After the render, so that the field is already tied to its message when it gets focus.
  useEffect(() => {
    if (!bad) return;
    form.current.elements[bad].focus();
    setBad(null);
  }, [bad]);

  function edit(name, value) {
    setValues((old) => ({ ...old, [name]: value }));
    setServer(({ [name]: _, form: __, ...rest }) => rest);
  }
  function toggle() {
    // The answer on its way belongs to this form, and may name a field the other one lacks.
    if (sending.current) return;
    setSignup(!signup);
    setValues((old) => ({ ...old, password: '' }));
    setSubmitted(false);
    setServer({});
  }
  async function submit(e) {
    e.preventDefault();
    if (sending.current) return;
    setSubmitted(true);
    setServer({});
    const wrong = problems(values, signup);
    const first = FIELDS.find((name) => wrong[name]);
    if (first) return setBad(first);
    sending.current = true;
    setBusy(true);
    const { name, email, password } = values;
    try {
      const data = await request('auth/' + (signup ? 'signup' : 'login'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(signup ? { name, email, password } : { email, password }),
      });
      // A dialog closed while waiting is a change of mind.
      if (alive.current) save(data.user, data.token);
    } catch (error) {
      if (!alive.current) return;
      sending.current = false;
      setBusy(false);
      const answer = refusal(error);
      setServer(answer);
      setBad(FIELDS.find((field) => answer[field]) ?? null);
    }
  }
  return { form, signup, values, errors, busy, edit, toggle, submit };
}

function Field({ name, label, error, hint, values, edit, children, ...input }) {
  const described = error ? name + '-error' : hint ? name + '-hint' : undefined;
  return (
    <div className="formField">
      <label htmlFor={'account-' + name}>{label}</label>
      <div className="control">
        <input
          id={'account-' + name}
          name={name}
          value={values[name]}
          onChange={(e) => edit(name, e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={described}
          required
          {...input}
        />
        {children}
      </div>
      {error ? (
        <p className="fieldError" id={name + '-error'}>
          {error}
        </p>
      ) : (
        hint && <small id={name + '-hint'}>{hint}</small>
      )}
    </div>
  );
}

function Password({ signup, ...field }) {
  const [shown, show] = useState(false);
  return (
    <Field
      name="password"
      label="Password"
      type={shown ? 'text' : 'password'}
      autoComplete={signup ? 'new-password' : 'current-password'}
      hint={signup ? 'At least 8 characters' : undefined}
      {...field}
    >
      <button
        type="button"
        className="reveal"
        aria-label="Show password"
        aria-pressed={shown}
        onClick={() => show(!shown)}
      >
        {shown ? <EyeOff /> : <Eye />}
      </button>
    </Field>
  );
}

function AccountForm({ reason, save }) {
  const { form, signup, values, errors, busy, edit, toggle, submit } = useAccountForm(save);
  const field = { values, edit };
  return (
    <form ref={form} onSubmit={submit} noValidate>
      <h2>{signup ? 'Create account' : (reason ?? 'Sign in')}</h2>
      {signup && (
        <Field
          name="name"
          label="Name"
          error={errors.name}
          autoComplete="name"
          maxLength="80"
          {...field}
        />
      )}
      <Field
        name="email"
        label="Email"
        type="email"
        error={errors.email}
        autoComplete="email"
        {...field}
      />
      <Password key={String(signup)} signup={signup} error={errors.password} {...field} />
      {errors.form && <p role="alert">{errors.form}</p>}
      {/* Not `disabled`, so that focus stays on the button while the server answers. */}
      <button className="primary" aria-disabled={busy}>
        {busy ? 'Please wait…' : signup ? 'Create account' : 'Sign in'}
      </button>
      <button type="button" className="link" aria-disabled={busy} onClick={toggle}>
        {signup ? 'Back to sign in' : 'Create an account'}
      </button>
    </form>
  );
}

// A dialog, so that signing in never takes the fan away from the live score.
export function Account({ account, reason, save, close, matchId, expire }) {
  const dialog = useRef(null);
  // Closing before the dialog leaves the page hands focus back to the button that opened it.
  useLayoutEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog ref={dialog} aria-label="Account" onCancel={close}>
      <div className="row">
        <Brand />
        <button className="icon" aria-label="Close" onClick={close}>
          <X />
        </button>
      </div>
      {account ? (
        <>
          <h2>{account.name}</h2>
          <p>{account.email}</p>
          {account.role === 'admin' && <p className="muted">Admin account</p>}
          <Notifications matchId={matchId} token={account.token} expire={expire} />
          <button
            className="primary"
            onClick={() => {
              forgetPush(matchId, account.token);
              save(null);
            }}
          >
            Sign out
          </button>
        </>
      ) : (
        <AccountForm reason={reason} save={save} />
      )}
    </dialog>
  );
}
