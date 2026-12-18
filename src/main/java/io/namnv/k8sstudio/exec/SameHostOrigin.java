package io.namnv.k8sstudio.exec;

import io.namnv.k8sstudio.actions.WriteGuardFilter;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.http.HttpStatus;
import org.springframework.web.socket.WebSocketHandler;
import org.springframework.web.socket.server.HandshakeInterceptor;

import java.util.Map;

/**
 * Same-origin check for the WebSocket handshakes (terminal, kubectl console), with the rule WriteGuardFilter uses for
 * writes: the Origin's host:port must be the Host the request came to. Spring's own check also compares the scheme,
 * which refuses every handshake behind a TLS-terminating proxy (https page, http to Kubemap). No Origin (not a browser)
 * passes, like Spring's default; the endpoints still need a signed-in session.
 */
public class SameHostOrigin implements HandshakeInterceptor {

    @Override
    public boolean beforeHandshake(ServerHttpRequest req, ServerHttpResponse res, WebSocketHandler h, Map<String, Object> attrs) {
        String origin = req.getHeaders().getOrigin();
        if (origin == null || WriteGuardFilter.sameHost(origin, req.getHeaders().getFirst("Host"))) return true;
        res.setStatusCode(HttpStatus.FORBIDDEN);
        return false;
    }

    @Override
    public void afterHandshake(ServerHttpRequest req, ServerHttpResponse res, WebSocketHandler h, Exception e) { }
}
