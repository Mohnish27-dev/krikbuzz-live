import { useState } from 'react';

// Storage can be blocked and its content broken: both count as signed out.
function storedAccount() {
  try {
    const stored = JSON.parse(sessionStorage.getItem('krik-user'));
    // Without a token there is no calling the API, and without a name nothing to show.
    if (typeof stored?.token !== 'string' || typeof stored.name !== 'string') return null;
    return { ...stored, role: stored.role === 'admin' ? 'admin' : 'fan' };
  } catch {
    return null;
  }
}

// Who is signed in, for this tab. The role is only for what to show: the server decides.
export function useAccount() {
  const [account, setAccount] = useState(storedAccount);
  const [expired, setExpired] = useState(false);
  function keep(profile) {
    try {
      sessionStorage.setItem('krik-user', JSON.stringify(profile));
    } catch {
      /* Blocked storage: the fan stays signed in for as long as the page is open. */
    }
    setAccount(profile);
  }
  function save(user, token) {
    keep(user ? { id: user.id, name: user.name, email: user.email, role: user.role, token } : null);
    setExpired(false);
  }
  // Signs out without touching anything else on screen.
  function expire() {
    keep(null);
    setExpired(true);
  }
  return { account, expired, save, expire };
}
