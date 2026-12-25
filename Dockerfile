# Build the Java application without copying local data or credentials.
FROM eclipse-temurin:17-jdk-jammy AS build
WORKDIR /build
COPY mvnw pom.xml ./
COPY .mvn/wrapper/maven-wrapper.properties .mvn/wrapper/
COPY src/main/ src/main/
RUN sh mvnw -B -ntp -Dmaven.test.skip=true package

# The runtime needs only the JRE, the application and a writable SQLite directory.
FROM eclipse-temurin:17-jre-jammy
WORKDIR /app
RUN mkdir /data && chown 10001:10001 /data
COPY --from=build /build/target/tomato-*.jar /app/tomato.jar
ENV DATABASE_PATH=/data/tomato.sqlite
USER 10001:10001
EXPOSE 3000
ENTRYPOINT ["java", "-Xms48m", "-Xmx220m", "-XX:ActiveProcessorCount=2", "-jar", "/app/tomato.jar"]
