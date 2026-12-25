import { Component, useLayoutEffect, useRef } from 'react';
import { forgetMatches } from './savedMatch';

// A card on the page. `action` is the control that sits beside the title.
export function Panel({ title, icon: Icon, action, headingRef, className, children, ...props }) {
  const heading = title && (
    // Focusable only where something moves focus to it.
    <h2 ref={headingRef} tabIndex={headingRef ? -1 : undefined}>
      {Icon && <Icon />}
      {title}
    </h2>
  );
  return (
    <section className={className ? 'panel ' + className : 'panel'} {...props}>
      {action ? (
        <div className="row heading">
          {heading}
          {action}
        </div>
      ) : (
        heading
      )}
      {children}
    </section>
  );
}

// A successful retry takes this button away, and focus would fall to the page with it.
export function TryAgain({ retry, heading, preventScroll }) {
  const button = useRef(null);
  useLayoutEffect(() => {
    const element = button.current;
    return () => {
      if (document.activeElement === element) heading.current?.focus({ preventScroll });
    };
  }, [heading, preventScroll]);
  return (
    <button ref={button} className="link" onClick={retry}>
      Try again
    </button>
  );
}

// Marks text that the AI wrote. The label says what kind of text it is.
export function AiMark({ label }) {
  return (
    <span className="ai" role="img" aria-label={label}>
      AI
    </span>
  );
}

// Grey bars in the shape of what is loading. The words for a screen reader stay with the caller.
export function Skeleton({ shape = 'lines', rows = 3 }) {
  return (
    <div className={'skeleton ' + shape} aria-hidden="true">
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} />
      ))}
    </div>
  );
}

// A screen that cannot be drawn says so instead of leaving a blank page. Moving to another
// screen tries again.
export class ErrorBoundary extends Component {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    forgetMatches();
    document.title = 'Something went wrong · Krikbuzz Live';
  }
  componentDidUpdate(before) {
    if (this.state.failed && before.place !== this.props.place) this.setState({ failed: false });
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="panel pad">
        <h1 tabIndex={-1}>Something went wrong</h1>
        <p role="alert">This screen could not be shown.</p>
        <button className="primary" onClick={() => location.reload()}>
          Reload the page
        </button>
      </div>
    );
  }
}
