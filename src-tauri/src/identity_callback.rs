//! Native loopback receiver for one pending identity transaction. No renderer access.
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::time::{Duration, Instant};

const PATH: &str = "/identity/callback";
const MAX_HEADERS: usize = 8192;

pub(crate) struct CallbackListener(TcpListener);

impl CallbackListener {
    pub(crate) fn bind() -> io::Result<Self> {
        let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        socket.set_nonblocking(true)?;
        Ok(Self(socket))
    }

    pub(crate) fn redirect_uri(&self) -> io::Result<String> {
        Ok(format!("http://{}{PATH}", self.0.local_addr()?))
    }

    // Consumes the listener, so a successful callback cannot be read twice.
    // Called on a blocking worker, not the Tauri main thread.
    pub(crate) fn receive(
        self,
        transaction: &str,
        state: &str,
        deadline: Instant,
        canceled: impl Fn() -> bool,
    ) -> io::Result<String> {
        let host = self.0.local_addr()?.to_string();
        loop {
            if canceled() {
                return Err(io::Error::from(io::ErrorKind::Interrupted));
            }
            if Instant::now() >= deadline {
                return Err(io::Error::from(io::ErrorKind::TimedOut));
            }
            match self.0.accept() {
                Ok((mut stream, _)) => {
                    let limit = deadline.min(Instant::now() + Duration::from_millis(500));
                    let code = read_headers(&mut stream, limit)
                        .and_then(|head| parse(&head, &host, transaction, state));
                    if canceled() || Instant::now() >= deadline {
                        continue;
                    }
                    let (status, text) = if code.is_some() {
                        (
                            "200 OK",
                            "Callback received. Return to the desktop app to complete sign-in.",
                        )
                    } else {
                        (
                            "400 Bad Request",
                            "This request did not match an active desktop sign-in.",
                        )
                    };
                    let _ = stream.set_write_timeout(Some(Duration::from_millis(100)));
                    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{text}", text.len());
                    if let Some(code) = code {
                        if canceled() || Instant::now() >= deadline {
                            continue;
                        }
                        return Ok(code);
                    }
                }
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(err) => return Err(err),
            }
        }
    }
}

fn read_headers(stream: &mut TcpStream, deadline: Instant) -> Option<String> {
    stream.set_nonblocking(false).ok()?;
    let mut raw = Vec::new();
    let mut chunk = [0; 512];
    while raw.len() < MAX_HEADERS {
        let remaining = deadline.checked_duration_since(Instant::now())?;
        stream.set_read_timeout(Some(remaining)).ok()?;
        let count = stream.read(&mut chunk).ok()?;
        if count == 0 {
            return None;
        }
        raw.extend_from_slice(&chunk[..count]);
        if let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            if end + 4 != raw.len() || raw.len() > MAX_HEADERS {
                return None;
            }
            return String::from_utf8(raw).ok();
        }
    }
    None
}

fn parse(head: &str, host: &str, transaction: &str, state: &str) -> Option<String> {
    let mut lines = head.strip_suffix("\r\n\r\n")?.split("\r\n");
    let target = lines
        .next()?
        .strip_prefix("GET ")?
        .strip_suffix(" HTTP/1.1")?;
    if !target.starts_with("/identity/callback?")
        || !target.bytes().all(|b| b.is_ascii_graphic())
        || target.contains(['#', '\\'])
    {
        return None;
    }
    let mut seen_host = false;
    for line in lines {
        let (name, value) = line.split_once(':')?;
        if !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') || name.is_empty() {
            return None;
        }
        if name.eq_ignore_ascii_case("host") {
            if seen_host || value.trim() != host {
                return None;
            }
            seen_host = true;
        }
        if name.eq_ignore_ascii_case("transfer-encoding")
            || name.eq_ignore_ascii_case("content-length") && value.trim() != "0"
        {
            return None;
        }
    }
    if !seen_host || transaction.is_empty() || state.is_empty() {
        return None;
    }
    let url = tauri::Url::parse(&format!("http://{host}{target}")).ok()?;
    let (mut tx, mut cs, mut code) = (None, None, None);
    for (name, value) in url.query_pairs() {
        let field = match name.as_ref() {
            "login_transaction_id" => &mut tx,
            "client_state" => &mut cs,
            "exchange_code" => &mut code,
            _ => return None,
        };
        if field.replace(value.into_owned()).is_some() {
            return None;
        }
    }
    if tx.as_deref() != Some(transaction) || cs.as_deref() != Some(state) {
        return None;
    }
    code.filter(|value| {
        value.len() == 43
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            && b"AEIMQUYcgkosw048".contains(&value.as_bytes()[42])
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    const CODE: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

    #[test]
    fn callback_rejects_wrong_method_host_state_and_duplicate_code() {
        let host = "127.0.0.1:23456";
        let request = format!("GET {PATH}?login_transaction_id=tx&client_state=state&exchange_code={CODE} HTTP/1.1\r\nHost: {host}\r\n\r\n");
        assert_eq!(parse(&request, host, "tx", "state").as_deref(), Some(CODE));
        for bad in [
            request.replace("GET", "POST"),
            request.replace(host, "localhost:23456"),
            request.replace("state=state", "state=other"),
            request.replace("id=tx", "id=other"),
            request.replace(" HTTP/", "&exchange_code=second HTTP/"),
            request.replace(PATH, "/elsewhere"),
            request.replace(CODE, &format!("{}B", &CODE[..42])),
        ] {
            assert!(parse(&bad, host, "tx", "state").is_none());
        }
    }

    #[test]
    fn listener_ignores_invalid_callback_then_consumes_matching_callback() {
        let listener = CallbackListener::bind().unwrap();
        let host = listener.0.local_addr().unwrap();
        assert_eq!(
            listener.redirect_uri().unwrap(),
            format!("http://{host}{PATH}")
        );
        let child = std::thread::spawn(move || {
            listener.receive(
                "tx",
                "state",
                Instant::now() + Duration::from_secs(3),
                || false,
            )
        });
        for (state, expected) in [("wrong", "400 Bad Request"), ("state", "200 OK")] {
            let mut client = TcpStream::connect(host).unwrap();
            client
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            write!(client, "GET {PATH}?login_transaction_id=tx&client_state={state}&exchange_code={CODE} HTTP/1.1\r\nHost: {host}\r\n\r\n").unwrap();
            let mut text = String::new();
            client.read_to_string(&mut text).unwrap();
            assert!(text.starts_with(&format!("HTTP/1.1 {expected}")) && !text.contains(CODE));
        }
        assert_eq!(child.join().unwrap().unwrap(), CODE);
        assert!(TcpStream::connect(host).is_err());
    }

    #[test]
    fn listener_times_out_or_cancels_without_a_callback() {
        for (canceled, expected) in [
            (true, io::ErrorKind::Interrupted),
            (false, io::ErrorKind::TimedOut),
        ] {
            let err = CallbackListener::bind()
                .unwrap()
                .receive("tx", "state", Instant::now(), || canceled)
                .unwrap_err();
            assert_eq!(err.kind(), expected);
        }
    }
}
