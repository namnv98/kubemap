package io.namnv.k8sstudio.exec;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.socket.server.standard.ServletServerContainerFactoryBean;
import org.springframework.web.socket.config.annotation.EnableWebSocket;
import org.springframework.web.socket.config.annotation.WebSocketConfigurer;
import org.springframework.web.socket.config.annotation.WebSocketHandlerRegistry;

/** WebSocket origins: SameHostOrigin (the page's host must be the one the request came to), so other sites can't open a shell. */
@Configuration
@EnableWebSocket
public class ExecConfig implements WebSocketConfigurer {

    private final ExecHandler handler;
    private final io.namnv.k8sstudio.remote.TunnelHandler tunnel;
    private final io.namnv.k8sstudio.kubectl.KubectlConsoleHandler kubectl;

    public ExecConfig(ExecHandler handler, io.namnv.k8sstudio.remote.TunnelHandler tunnel, io.namnv.k8sstudio.kubectl.KubectlConsoleHandler kubectl) {
        this.handler = handler;
        this.tunnel = tunnel;
        this.kubectl = kubectl;
    }

    @Override
    public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) {
        // origin: SameHostOrigin instead of Spring's check, which also compares http/https and so refuses every handshake
        // behind a TLS proxy (Cloudflare Tunnel, ingress). "*" only turns Spring's check off; ours still runs.
        registry.addHandler(handler, "/api/exec").setAllowedOriginPatterns("*").addInterceptors(new SameHostOrigin());
        registry.addHandler(kubectl, "/api/kubectl/run").setAllowedOriginPatterns("*").addInterceptors(new SameHostOrigin()); // viewers too (reads only, checked per command)
        // TCP tunnel for port-forwards (remote-access port only, see RemoteProxyFilter); the interceptor checks the token
        registry.addHandler(tunnel, "/tunnel/*").addInterceptors(tunnel);
    }

    /** messages up to 4 MiB (Tomcat's default is 8 KiB): a pasted YAML / heredoc for the kubectl console comes in one message */
    @Bean
    public ServletServerContainerFactoryBean webSocketContainer() {
        ServletServerContainerFactoryBean c = new ServletServerContainerFactoryBean();
        c.setMaxTextMessageBufferSize(4 << 20);
        c.setMaxBinaryMessageBufferSize(4 << 20);
        return c;
    }
}
