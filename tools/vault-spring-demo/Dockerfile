FROM eclipse-temurin:21-jre
WORKDIR /app
COPY target/app.jar /app/app.jar
# application.yaml: mounted from the ConfigMap at /app/config/ (Spring Boot reads ./config/ by default)
USER 1000
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
