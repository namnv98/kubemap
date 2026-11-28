package demo;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import java.time.Instant;
import java.util.Map;

/**
 * Plain Spring Boot app, nothing Vault-specific: application.yaml comes from a ConfigMap, the DB credentials from
 * environment variables (DB_USER / DB_PASSWORD) that the Deployment takes from Secret db-secret, which External Secrets
 * Operator keeps in sync with Vault.
 */
@SpringBootApplication
@RestController
public class App {

    @Value("${app.db.url}") String url;
    @Value("${app.db.username}") String username;
    @Value("${app.db.password}") String password;
    private final Instant started = Instant.now();

    public static void main(String[] args) {
        SpringApplication.run(App.class, args);
    }

    @GetMapping("/info")
    Map<String, String> info() {
        String masked = password.isEmpty() ? "" : password.charAt(0) + "*".repeat(password.length() - 1);
        return Map.of("url", url, "username", username, "password", masked, "startedAt", started.toString());
    }
}
