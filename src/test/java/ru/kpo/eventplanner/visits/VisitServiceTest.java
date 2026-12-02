package ru.kpo.eventplanner.visits;

import java.sql.Timestamp;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import java.util.stream.Stream;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.EnumSource;
import org.junit.jupiter.params.provider.MethodSource;
import org.mockito.ArgumentMatchers;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.web.server.ResponseStatusException;
import ru.kpo.eventplanner.visits.VisitService.Conflict;
import ru.kpo.eventplanner.visits.VisitService.Event;
import ru.kpo.eventplanner.visits.VisitService.Status;
import ru.kpo.eventplanner.visits.VisitService.TimeConflict;
import ru.kpo.eventplanner.visits.VisitService.Visit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.contains;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

class VisitServiceTest {
    private static final UUID USER = UUID.fromString("1131b83d-729d-42a8-9717-2ca19f33d6ac");
    private static final UUID VISIT = UUID.fromString("93456f09-674d-435c-b772-9d2cb81b3335");
    private static final long EVENT_ID = 42L;
    private static final Instant START = Instant.parse("2030-01-03T07:00:00Z");
    private static final Instant END = START.plusSeconds(3600);
    private static final Conflict OVERLAP = new Conflict(
            UUID.fromString("a5a6a093-79bf-4020-b414-bf7ca7d0f3ba"),
            43L, "Другой сеанс", START.plusSeconds(900), END.plusSeconds(900));
    private static final Event EVENT = new Event(
            EVENT_ID, "Тестовый концерт", true, "Хельсинки", "Europe/Helsinki",
            null, null, "https://example.test/event");

    private final JdbcTemplate db = mock(JdbcTemplate.class);
    private final VisitService visits = new VisitService(db);

    @BeforeEach
    void existingUser() {
        when(db.queryForList(contains("FOR UPDATE"), eq(UUID.class), eq(USER))).thenReturn(List.of(USER));
    }

    @ParameterizedTest(name = "{0}")
    @MethodSource("invalidVisits")
    void rejectsInvalidStatusAndTimeBeforeChangingTheSchedule(
            String description, Status status, Instant start, Instant end) {
        assertThatThrownBy(() -> visits.create(USER, EVENT_ID, status, start, end, false))
                .isInstanceOfSatisfying(ResponseStatusException.class,
                        error -> assertThat(error.getStatusCode()).isEqualTo(HttpStatus.BAD_REQUEST));
        verify(db).queryForList(contains("FOR UPDATE"), eq(UUID.class), eq(USER));
        verifyNoMoreInteractions(db);
    }

    private static Stream<Arguments> invalidVisits() {
        return Stream.of(
                Arguments.of("missing status", null, START, END),
                Arguments.of("planned visit without time", Status.PLANNED, null, null),
                Arguments.of("start without end", Status.WANT_TO_VISIT, START, null),
                Arguments.of("end without start", Status.VISITED, null, END),
                Arguments.of("same start and end", Status.PLANNED, START, START),
                Arguments.of("end before start", Status.PLANNED, END, START)
        );
    }

    @ParameterizedTest
    @EnumSource(value = Status.class, names = {"WANT_TO_VISIT", "VISITED"})
    void allowsVisitsWithoutTimeForOptionalStatuses(Status status) {
        availableEvent(false);
        var saved = new Visit(VISIT, EVENT, status, null, null, false, false, START, START);
        when(db.queryForObject(contains("INSERT INTO user_visits"), eq(UUID.class),
                eq(USER), eq(EVENT_ID), eq(status.name()), isNull(), isNull(), eq(false)))
                .thenReturn(VISIT);
        savedVisit(saved);

        assertThat(visits.create(USER, EVENT_ID, status, null, null, true)).isEqualTo(saved);
        verify(db, never()).query(contains("ORDER BY v.start_at,v.id"),
                ArgumentMatchers.<RowMapper<Conflict>>any(), eq(USER), isNull(), isNull(), any(), any());
    }

    @Test
    void rejectsSavingAnEventAlreadyInTheUsersSchedule() {
        availableEvent(true);

        assertThatThrownBy(() -> visits.create(USER, EVENT_ID, Status.WANT_TO_VISIT, null, null, false))
                .isInstanceOfSatisfying(ResponseStatusException.class,
                        error -> assertThat(error.getStatusCode()).isEqualTo(HttpStatus.CONFLICT));
        noVisitInserted();
    }

    @Test
    void reportsAnOverlapBeforeSavingAnUnconfirmedVisit() {
        availableEvent(false);
        overlappingVisit();

        assertThatThrownBy(() -> visits.create(USER, EVENT_ID, Status.PLANNED, START, END, false))
                .isInstanceOfSatisfying(TimeConflict.class,
                        error -> assertThat(error.conflicts()).containsExactly(OVERLAP));
        noVisitInserted();
    }

    @Test
    void savesAnOverlappingVisitWithTheExplicitConfirmation() {
        availableEvent(false);
        overlappingVisit();
        var saved = new Visit(VISIT, EVENT, Status.PLANNED, START, END, true, true, START, START);
        when(db.queryForObject(contains("INSERT INTO user_visits"), eq(UUID.class), eq(USER), eq(EVENT_ID),
                eq(Status.PLANNED.name()), eq(Timestamp.from(START)), eq(Timestamp.from(END)), eq(true)))
                .thenReturn(VISIT);
        savedVisit(saved);

        assertThat(visits.create(USER, EVENT_ID, Status.PLANNED, START, END, true)).isEqualTo(saved);
        verify(db).queryForObject(contains("INSERT INTO user_visits"), eq(UUID.class), eq(USER), eq(EVENT_ID),
                eq(Status.PLANNED.name()), eq(Timestamp.from(START)), eq(Timestamp.from(END)), eq(true));
    }

    private void availableEvent(boolean alreadySaved) {
        when(db.queryForObject(contains("FROM events WHERE id=? AND is_active"), eq(Boolean.class), eq(EVENT_ID)))
                .thenReturn(true);
        when(db.queryForObject(contains("FROM user_visits WHERE user_id=? AND event_id=?"),
                eq(Boolean.class), eq(USER), eq(EVENT_ID))).thenReturn(alreadySaved);
    }

    private void overlappingVisit() {
        when(db.query(contains("ORDER BY v.start_at,v.id"), ArgumentMatchers.<RowMapper<Conflict>>any(),
                eq(USER), isNull(), isNull(), eq(Timestamp.from(END)), eq(Timestamp.from(START))))
                .thenReturn(List.of(OVERLAP));
    }

    private void savedVisit(Visit visit) {
        when(db.query(contains("AND v.id=?"), ArgumentMatchers.<RowMapper<Visit>>any(), eq(USER), eq(VISIT)))
                .thenReturn(List.of(visit));
    }

    private void noVisitInserted() {
        verify(db, never()).queryForObject(contains("INSERT INTO user_visits"), eq(UUID.class),
                eq(USER), eq(EVENT_ID), any(), any(), any(), any());
    }
}
