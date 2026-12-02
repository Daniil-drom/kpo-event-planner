package ru.kpo.eventplanner.auth;

import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentMatchers;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.security.core.userdetails.UsernameNotFoundException;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.web.server.ResponseStatusException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.contains;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class AuthServiceTest {
    private static final UUID USER_ID = UUID.fromString("1cd04836-a126-4c26-9319-d5fb80982483");
    private static final String EMAIL = "planner@example.test";
    private static final String HASH = "encoded-test-password";

    private final JdbcTemplate db = mock(JdbcTemplate.class);
    private final PasswordEncoder passwords = mock(PasswordEncoder.class);
    private final AuthService auth = new AuthService(db, passwords);

    @Test
    void registersWithNormalizedEmailAndEncodedPasswordAtTheBcryptByteLimit() {
        String password = "я".repeat(36);
        var account = new AuthService.Account(USER_ID, EMAIL);
        when(passwords.encode(password)).thenReturn(HASH);
        when(db.queryForObject(contains("INSERT INTO users"),
                ArgumentMatchers.<RowMapper<AuthService.Account>>any(), eq(EMAIL), eq(HASH)))
                .thenReturn(account);

        assertThat(auth.register("  Planner@Example.Test \t", password)).isEqualTo(account);
        verify(passwords).encode(password);
        verify(db).queryForObject(contains("INSERT INTO users"),
                ArgumentMatchers.<RowMapper<AuthService.Account>>any(), eq(EMAIL), eq(HASH));
    }

    @Test
    void rejectsAPasswordAbove72Utf8BytesBeforeEncodingOrSaving() {
        assertThatThrownBy(() -> auth.register(EMAIL, "я".repeat(36) + "x"))
                .isInstanceOfSatisfying(ResponseStatusException.class,
                        error -> assertThat(error.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST));
        verifyNoInteractions(passwords, db);
    }

    @Test
    void mapsRegistrationOfAnExistingEmailToAConflict() {
        when(passwords.encode("test-password")).thenReturn(HASH);
        when(db.queryForObject(contains("INSERT INTO users"),
                ArgumentMatchers.<RowMapper<AuthService.Account>>any(), eq(EMAIL), eq(HASH)))
                .thenThrow(new DuplicateKeyException("Email already exists"));

        assertThatThrownBy(() -> auth.register("Planner@Example.Test", "test-password"))
                .isInstanceOfSatisfying(ResponseStatusException.class,
                        error -> assertThat(error.getStatusCode()).isEqualTo(HttpStatus.CONFLICT));
    }

    @Test
    void looksUpTheSameAccountRegardlessOfEmailCaseOrSurroundingWhitespace() {
        var principal = new AccountPrincipal(USER_ID, EMAIL, HASH);
        when(db.query(contains("FROM users WHERE email=?"),
                ArgumentMatchers.<RowMapper<AccountPrincipal>>any(), eq(EMAIL)))
                .thenReturn(List.of(principal));

        assertThat(auth.loadUserByUsername("  PLANNER@EXAMPLE.TEST ")).isSameAs(principal);
    }

    @Test
    void reportsAnUnknownLoginAsInvalidCredentials() {
        when(db.query(contains("FROM users WHERE email=?"),
                ArgumentMatchers.<RowMapper<AccountPrincipal>>any(), eq(EMAIL)))
                .thenReturn(List.of());

        assertThatThrownBy(() -> auth.loadUserByUsername(EMAIL))
                .isInstanceOf(UsernameNotFoundException.class);
    }
}
