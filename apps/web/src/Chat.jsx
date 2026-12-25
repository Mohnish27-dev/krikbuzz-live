import { useContext, useLayoutEffect, useRef, useState } from 'react';
import { MessagesSquare, Send } from 'lucide-react';
import { useChat } from './useChat';
import { Panel, Skeleton, TryAgain } from './ui';
import { SavedScore } from './useMatch';

// When what has focus goes away, focus moves to the heading instead of falling to the page.
function useKeepFocus(heading) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const element = ref.current;
    return () => {
      if (element.contains(document.activeElement)) heading.current?.focus();
    };
  }, [heading]);
  return ref;
}

// A session that runs out takes the form away, perhaps with the cursor in it.
function Composer({ heading, name, text, sending, edit, submit, takeFocus }) {
  const form = useKeepFocus(heading);
  return (
    <form ref={form} className="entry" onSubmit={submit}>
      <input
        autoFocus={takeFocus}
        value={text}
        onChange={(e) => edit(e.target.value)}
        maxLength="240"
        placeholder={'Message as ' + name}
        aria-label="Chat message"
      />
      {/* Not `disabled`, so that focus stays on the button while the message is checked. */}
      <button aria-label="Send message" aria-disabled={sending}>
        <Send />
      </button>
    </form>
  );
}

function Message({ message, mine }) {
  return (
    <div className={'message' + (mine ? ' mine' : '')}>
      <small>
        {message.name}
        {mine && ' · You'} · {new Date(message.createdAt).toLocaleTimeString()}
      </small>
      {message.text}
    </div>
  );
}

function Messages({ chat, userId, heading }) {
  const { messages, loaded, failed } = chat;
  if (!loaded && !failed)
    return (
      <>
        <p className="sr-only" role="status">
          Loading messages…
        </p>
        <Skeleton shape="rows" />
      </>
    );
  return (
    <>
      {failed && (
        <>
          <p role="alert">Could not load the messages.</p>
          <TryAgain retry={chat.reload} heading={heading} />
        </>
      )}
      {loaded && !messages.length && <p>No messages yet. Start the conversation.</p>}
      {/* A new element once the history is in, so a screen reader does not read all of it out. */}
      <div key={String(loaded)} role="log" aria-live="polite">
        {messages.toReversed().map((m) => (
          <Message key={m.id} message={m} mine={m.userId === userId} />
        ))}
      </div>
    </>
  );
}

function Room({ account, signIn, heading, ...feed }) {
  const chat = useChat({ ...feed, token: account?.token ?? null });
  const [draft, setDraft] = useState({ by: null, text: '' });
  // A draft outlives a session that ran out, but another fan never sees it.
  const text = draft.by === account?.id ? draft.text : '';
  // The button that opened the dialog is gone after signing in, so the box takes the focus.
  const [askedToSignIn, setAskedToSignIn] = useState(false);

  function askToSignIn() {
    setAskedToSignIn(true);
    signIn();
  }

  async function submit(e) {
    e.preventDefault();
    if (!text.trim()) return;
    // Cleared only if the fan has not typed something else while it was being sent.
    if (await chat.send(text))
      setDraft((now) => (now.text === text ? { by: null, text: '' } : now));
  }

  return (
    <>
      <p className="muted">Talk with everyone watching this match.</p>
      {account ? (
        <Composer
          heading={heading}
          name={account.name}
          text={text}
          sending={chat.sending}
          edit={(value) => setDraft({ by: account.id, text: value })}
          submit={submit}
          takeFocus={askedToSignIn}
        />
      ) : (
        <button className="primary signIn" onClick={askToSignIn}>
          Sign in to chat
        </button>
      )}
      {account && chat.problem && <p role="alert">{chat.problem}</p>}
      <Messages chat={chat} userId={account?.id} heading={heading} />
    </>
  );
}

export function Chat({ status, ...room }) {
  const heading = useRef(null);
  const saved = useContext(SavedScore);
  return (
    <Panel className="pad chat" title="Fan chat" icon={MessagesSquare} headingRef={heading}>
      {status === 'Preview' ? (
        <p>Chat is off in this simulated preview.</p>
      ) : saved ? (
        <p>Chat needs a connection. You are looking at a saved score.</p>
      ) : (
        <Room heading={heading} {...room} />
      )}
    </Panel>
  );
}
