import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { streamPost } from '../api';
import Modal from './Modal';

// Shows the link when the finished output holds `match`.
export function outputLink(log, running, link) {
  return !running && link && log.includes(link.match) ? link : null;
}

// Runs a streaming POST and shows its output as it arrives. Closing is blocked
// while it runs, so a compose run is never abandoned half-read. `link` is an
// optional { match, to, label }: a link that shows when the output holds `match`.
export default function StreamModal({ title, url, body, onClose, onDone, link }) {
  const [log, setLog] = useState('');
  const [running, setRunning] = useState(true);
  const preRef = useRef(null);
  const payload = JSON.stringify(body ?? null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await streamPost(url, (chunk) => {
          if (!cancelled) setLog((t) => t + chunk);
        }, JSON.parse(payload));
      } catch (err) {
        if (!cancelled) setLog((t) => `${t}\n${err.message}\n`);
      } finally {
        if (!cancelled) {
          setRunning(false);
          onDone?.();
        }
      }
    })();
    return () => { cancelled = true; };
    // onDone is called once at the end; re-running on its identity would
    // restart the stream on every parent render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, payload]);

  useEffect(() => {
    if (preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight;
  }, [log]);

  const shown = outputLink(log, running, link);
  return (
    <Modal title={title} onClose={running ? () => {} : onClose} flush
           footer={<>
             {shown && <Link className="btn primary" to={shown.to} onClick={onClose}>{shown.label}</Link>}
             <button className="btn" onClick={onClose} disabled={running}>
               {running ? 'Running…' : 'Close'}
             </button>
           </>}>
      <pre className="stream" ref={preRef} style={{ maxHeight: '50vh' }}>{log || 'Starting…'}</pre>
    </Modal>
  );
}
