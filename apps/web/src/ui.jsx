import { useLayoutEffect, useRef } from 'react';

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
