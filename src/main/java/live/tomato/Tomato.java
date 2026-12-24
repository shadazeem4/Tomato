package live.tomato;

import io.swagger.v3.oas.annotations.OpenAPIDefinition;
import io.swagger.v3.oas.annotations.info.Info;
import io.swagger.v3.oas.annotations.security.SecurityScheme;
import io.swagger.v3.oas.annotations.enums.SecuritySchemeType;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.scheduling.annotation.EnableScheduling;

import java.time.Clock;
import java.util.List;

@SpringBootApplication
@EnableScheduling
@OpenAPIDefinition(info = @Info(title = "Tomato Live", version = "0.3.0"))
@SecurityScheme(name = "bearer", type = SecuritySchemeType.HTTP, scheme = "bearer", bearerFormat = "JWT")
public class Tomato {
    @Bean
    Clock clock() {
        return Clock.systemUTC();
    }

    public static void main(String[] args) throws Exception {
        if (List.of(args).contains("--simulate")) {
            Simulator.run(args);
            return;
        }
        SpringApplication app = new SpringApplication(Tomato.class);
        if (List.of(args).contains("--admin")) {
            app.setWebApplicationType(WebApplicationType.NONE);
            app.setAdditionalProfiles("admin");
            try (var context = app.run(args)) {
                System.out.println(context.getBean(Actors.class).adminToken());
            }
        } else {
            app.run(args);
        }
    }
}
