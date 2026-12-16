package com.masatto.mytask.plan;

import java.time.Clock;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalTime;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.EnumSet;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import com.masatto.mytask.area.AreaService;
import com.masatto.mytask.common.ApiError;
import com.masatto.mytask.common.ApiException;
import com.masatto.mytask.plan.dto.PlanImportRequest;
import com.masatto.mytask.plan.dto.PlanImportResponse;
import com.masatto.mytask.plan.dto.PlanImportResponse.Action;
import com.masatto.mytask.plan.dto.PlanImportResponse.SubAction;
import com.masatto.mytask.rule.PatternType;
import com.masatto.mytask.rule.RecurrencePattern;
import com.masatto.mytask.rule.RecurrenceRuleRepository;
import com.masatto.mytask.rule.RuleService;
import com.masatto.mytask.rule.Weekday;
import com.masatto.mytask.rule.dto.PatternDto;
import com.masatto.mytask.rule.dto.RuleRequest;
import com.masatto.mytask.task.Priority;
import com.masatto.mytask.task.Task;
import com.masatto.mytask.task.TaskRepository;
import com.masatto.mytask.task.TaskStatus;

import lombok.RequiredArgsConstructor;

/**
 * 計画の取り込み（api-design 9章）。親タスクとサブタスクをまとめて1つのトランザクションで登録する。
 * 同じタイトルの親タスクが既にあるものは飛ばす（同じ計画を2回取り込んでも二重にならない）。
 * updateExisting なら、同じタイトルの未完了の親タスクを飛ばさずに更新する（再計画。api-design 9.3）。
 * 繰り返しルールも同じ JSON で取り込める（api-design 9.2）。こちらも同じタイトルのルールがあれば飛ばす。
 */
@Service
@RequiredArgsConstructor
public class PlanImportService {

    /** 確認画面に出す、繰り返しの次の発生日の数 */
    private static final int NEXT_DATES = 3;

    private final TaskRepository taskRepository;
    private final RecurrenceRuleRepository ruleRepository;
    private final RuleService ruleService;
    private final AreaService areaService;
    private final Clock clock;

    /** 入力を解釈した繰り返しルール1件 */
    private record ParsedRule(RuleRequest request, RecurrencePattern pattern) {
    }

    /**
     * 入力を解釈した結果。親1件とそのサブタスク。scheduled は期限を自動で割り振ったサブタスク。
     * priorityGiven は JSON に優先度が書かれていたか（更新のとき、書かれていなければ今の優先度を残す）
     */
    private record ParsedTask(String title, String memo, LocalDate dueDate, LocalTime dueTime, Priority priority,
            boolean priorityGiven, boolean done, Integer estimateMinutes, List<ParsedTask> subtasks,
            boolean scheduled) {

        ParsedTask withSubtasks(List<ParsedTask> newSubtasks) {
            return new ParsedTask(title, memo, dueDate, dueTime, priority, priorityGiven, done, estimateMinutes,
                    newSubtasks, scheduled);
        }

        ParsedTask scheduledOn(LocalDate date) {
            return new ParsedTask(title, memo, date, null, priority, priorityGiven, done, estimateMinutes, subtasks,
                    true);
        }
    }

    @Transactional
    public PlanImportResponse importPlan(PlanImportRequest request, boolean dryRun) {
        List<PlanImportRequest.PlanTask> planTasks = request.tasks() == null ? List.of() : request.tasks();
        List<PlanImportRequest.PlanRule> planRules = request.rules() == null ? List.of() : request.rules();
        if (planTasks.isEmpty() && planRules.isEmpty()) {
            throw ApiException.validation("tasks", "タスクも繰り返しも1件もありません");
        }
        areaService.checkExists(request.areaId(), "areaId");
        LocalDate today = LocalDate.now(clock);
        List<ApiError.FieldError> errors = new ArrayList<>();
        List<ParsedTask> parsed = parse(planTasks, errors);
        List<ParsedRule> parsedRules = parseRules(planRules, request.areaId(), today, errors);
        if (!errors.isEmpty()) {
            throw ApiException.validation(errors);
        }
        if (!Boolean.FALSE.equals(request.scheduleSubtasks())) {
            parsed = scheduleSubtasks(parsed, today);
        }

        Instant now = Instant.now(clock);
        boolean updateExisting = Boolean.TRUE.equals(request.updateExisting());
        Set<String> seen = new HashSet<>();
        List<PlanImportResponse.Row> rows = new ArrayList<>();
        int created = 0;
        int updated = 0;
        for (ParsedTask p : parsed) {
            boolean repeated = !seen.add(p.title());
            if (!repeated && !taskRepository.existsByParentIdIsNullAndTitle(p.title())) {
                created++;
                Long id = dryRun ? null : save(p, request.areaId(), now);
                rows.add(createRow(Action.CREATE, id, p));
                continue;
            }
            Optional<Task> target = repeated || !updateExisting ? Optional.empty()
                    : taskRepository.findByParentIdIsNullAndTitleOrderByIdAsc(p.title()).stream()
                            .filter(t -> !t.isDone())
                            .findFirst();
            if (target.isEmpty()) {
                rows.add(createRow(Action.SKIP_DUPLICATE, null, p));
                continue;
            }
            updated++;
            rows.add(update(target.get(), p, now, dryRun));
        }
        List<PlanImportResponse.RuleRow> ruleRows = importRules(parsedRules, today, dryRun);
        int rulesCreated = (int) ruleRows.stream().filter(r -> r.action() == Action.CREATE).count();
        return new PlanImportResponse(created, updated, rows.size() - created - updated, rows, rulesCreated,
                ruleRows.size() - rulesCreated, ruleRows);
    }

    private static PlanImportResponse.Row createRow(Action action, Long id, ParsedTask p) {
        return new PlanImportResponse.Row(action, id, p.title(), p.dueDate(), p.dueTime(), p.priority(), p.done(),
                p.estimateMinutes(),
                p.subtasks().stream()
                        .map(s -> new PlanImportResponse.SubRow(s.title(), SubAction.CREATE, s.done(),
                                s.estimateMinutes(), s.dueDate(), s.scheduled()))
                        .toList());
    }

    // ---- 既存の親タスクの更新（再計画。api-design 9.3） -------------------------------

    /**
     * JSON に書かれた項目だけを変える（書かれていない項目は今の値を残す）。エリアは変えない。
     * サブタスクはタイトルで突き合わせ、未完了なら更新、完了済みならそのまま、無ければ追加する。
     * JSON に無い既存のサブタスクは消さずに残す。
     */
    private PlanImportResponse.Row update(Task parent, ParsedTask p, Instant now, boolean dryRun) {
        Map<String, Task> existing = new LinkedHashMap<>();
        for (Task sub : taskRepository.findByParentIdOrderByIdAsc(parent.getId())) {
            existing.putIfAbsent(sub.getTitle(), sub);
        }
        List<PlanImportResponse.SubRow> subRows = new ArrayList<>();
        for (ParsedTask s : p.subtasks()) {
            Task match = existing.remove(s.title());
            boolean done = p.done() || s.done();
            if (match != null && match.isDone()) {
                subRows.add(new PlanImportResponse.SubRow(s.title(), SubAction.KEEP, true, match.getEstimateMinutes(),
                        match.getDueDate(), false));
                continue;
            }
            if (match == null) {
                if (!dryRun) {
                    Task sub = newTask(s, parent.getId(), parent.getAreaId(), now);
                    if (done) {
                        sub.changeStatus(TaskStatus.DONE, now);
                    }
                    taskRepository.save(sub);
                }
                subRows.add(new PlanImportResponse.SubRow(s.title(), SubAction.CREATE, done, s.estimateMinutes(),
                        s.dueDate(), s.scheduled()));
                continue;
            }
            if (!dryRun) {
                applyChanges(match, s, now);
                if (done) {
                    match.changeStatus(TaskStatus.DONE, now);
                }
            }
            subRows.add(new PlanImportResponse.SubRow(s.title(), SubAction.UPDATE, done,
                    s.estimateMinutes() != null ? s.estimateMinutes() : match.getEstimateMinutes(),
                    s.dueDate() != null ? s.dueDate() : match.getDueDate(), s.scheduled()));
        }
        if (!dryRun) {
            applyChanges(parent, p, now);
            List<Task> subs = taskRepository.findByParentIdOrderByIdAsc(parent.getId());
            if (p.done()) {
                // 完了の親は、JSON に無いサブタスクも含めてすべて完了にする（未完了のサブタスクが残る完了の親は作れない）
                subs.forEach(sub -> sub.changeStatus(TaskStatus.DONE, now));
                parent.changeStatus(TaskStatus.DONE, now);
            } else if (parent.getStatus() == TaskStatus.TODO && subs.stream().anyMatch(Task::isDone)) {
                parent.changeStatus(TaskStatus.IN_PROGRESS, now);
            }
        }
        return new PlanImportResponse.Row(Action.UPDATE, parent.getId(), p.title(),
                p.dueDate() != null ? p.dueDate() : parent.getDueDate(),
                p.dueDate() != null ? p.dueTime() : parent.getDueTime(),
                p.priorityGiven() ? p.priority() : parent.getPriority(),
                p.done(),
                p.estimateMinutes() != null ? p.estimateMinutes() : parent.getEstimateMinutes(),
                subRows);
    }

    private static void applyChanges(Task task, ParsedTask p, Instant now) {
        if (p.memo() != null) {
            task.setMemo(p.memo());
        }
        if (p.dueDate() != null) {
            task.setDue(p.dueDate(), p.dueTime());
        }
        if (p.priorityGiven()) {
            task.setPriority(p.priority());
        }
        if (p.estimateMinutes() != null) {
            task.setEstimateMinutes(p.estimateMinutes());
        }
        task.touch(now);
    }

    /**
     * 繰り返しルールを登録する。登録はルールの画面と同じ処理（RuleService.create）で行うので、
     * 今日が発生日なら、その回のタスクもすぐに作られる。
     */
    private List<PlanImportResponse.RuleRow> importRules(List<ParsedRule> rules, LocalDate today, boolean dryRun) {
        Set<String> seen = new HashSet<>();
        List<PlanImportResponse.RuleRow> rows = new ArrayList<>();
        for (ParsedRule p : rules) {
            RuleRequest r = p.request();
            boolean duplicate = !seen.add(r.title()) || ruleRepository.existsByTitle(r.title());
            Long id = null;
            if (!duplicate && !dryRun) {
                id = ruleService.create(r).id();
            }
            rows.add(new PlanImportResponse.RuleRow(
                    duplicate ? Action.SKIP_DUPLICATE : Action.CREATE,
                    id, r.title(), r.pattern(), r.startDate(), r.endDate(), r.dueTime(), r.priority(),
                    r.estimateMinutes(),
                    r.subtaskTemplates().stream()
                            .map(t -> new PlanImportResponse.RuleSubRow(t.title(), t.estimateMinutes()))
                            .toList(),
                    p.pattern().nextOccurrences(today, NEXT_DATES)));
        }
        return rows;
    }

    private Long save(ParsedTask p, Long areaId, Instant now) {
        Task parent = newTask(p, null, areaId, now);
        taskRepository.save(parent);
        boolean anyDone = false;
        for (ParsedTask s : p.subtasks()) {
            Task sub = newTask(s, parent.getId(), areaId, now);
            // 親を完了にするなら、サブタスクもすべて完了にする（未完了のサブタスクが残る完了の親は作れない）
            if (p.done() || s.done()) {
                sub.changeStatus(TaskStatus.DONE, now);
                anyDone = true;
            }
            taskRepository.save(sub);
        }
        if (p.done()) {
            parent.changeStatus(TaskStatus.DONE, now);
        } else if (anyDone) {
            parent.changeStatus(TaskStatus.IN_PROGRESS, now);
        }
        return parent.getId();
    }

    private static Task newTask(ParsedTask p, Long parentId, Long areaId, Instant now) {
        Task task = Task.create(p.title(), p.memo(), p.dueDate(), p.dueTime(), p.priority(), parentId, now);
        task.setAreaId(areaId);
        task.setEstimateMinutes(p.estimateMinutes());
        return task;
    }

    // ---- サブタスクの期限の割り振り（api-design 11.2） ----------------------------------

    /**
     * 期限のある未完了の親ごとに、期限も完了も無いサブタスクへ期限を割り振る。
     * 期間は計画の並び順で「前の親の期限の翌日」から（最初の親は今日から）その親の期限まで。
     */
    private static List<ParsedTask> scheduleSubtasks(List<ParsedTask> tasks, LocalDate today) {
        List<ParsedTask> result = new ArrayList<>();
        LocalDate previousDue = null;
        for (ParsedTask task : tasks) {
            boolean target = task.dueDate() != null && !task.done();
            result.add(target ? task.withSubtasks(scheduled(task, SubtaskScheduler.windowStart(previousDue, today)))
                    : task);
            // 完了の親の期限は次の期間を縛らない（終わっているなら、次は今日から始められる）
            if (task.done()) {
                previousDue = null;
            } else if (task.dueDate() != null) {
                previousDue = task.dueDate();
            }
        }
        return result;
    }

    private static List<ParsedTask> scheduled(ParsedTask parent, LocalDate start) {
        List<Integer> targetIndexes = new ArrayList<>();
        for (int i = 0; i < parent.subtasks().size(); i++) {
            ParsedTask sub = parent.subtasks().get(i);
            if (sub.dueDate() == null && !sub.done()) {
                targetIndexes.add(i);
            }
        }
        List<LocalDate> dates = SubtaskScheduler.spread(start, parent.dueDate(),
                targetIndexes.stream().map(i -> parent.subtasks().get(i).estimateMinutes()).toList());
        List<ParsedTask> subtasks = new ArrayList<>(parent.subtasks());
        for (int k = 0; k < targetIndexes.size(); k++) {
            int i = targetIndexes.get(k);
            subtasks.set(i, subtasks.get(i).scheduledOn(dates.get(k)));
        }
        return subtasks;
    }

    // ---- 入力の解釈 -----------------------------------------------------------

    /** 日付・時刻・優先度を解釈する。誤りは errors に集め、すべての項目を見てから返す */
    private static List<ParsedTask> parse(List<PlanImportRequest.PlanTask> tasks, List<ApiError.FieldError> errors) {
        List<ParsedTask> result = new ArrayList<>();
        for (int i = 0; i < tasks.size(); i++) {
            PlanImportRequest.PlanTask t = tasks.get(i);
            String path = "tasks[" + i + "]";
            List<ParsedTask> subtasks = new ArrayList<>();
            List<PlanImportRequest.PlanSubtask> subs = t.subtasks() == null ? List.of() : t.subtasks();
            for (int j = 0; j < subs.size(); j++) {
                PlanImportRequest.PlanSubtask s = subs.get(j);
                subtasks.add(parseOne(path + ".subtasks[" + j + "]", s.title(), s.memo(), s.dueDate(), s.dueTime(),
                        s.priority(), s.done(), s.estimateMinutes(), List.of(), errors));
            }
            result.add(parseOne(path, t.title(), t.memo(), t.dueDate(), t.dueTime(), t.priority(), t.done(),
                    t.estimateMinutes(), subtasks, errors));
        }
        return result;
    }

    private static ParsedTask parseOne(String path, String title, String memo, String dueDate, String dueTime,
            String priority, Boolean done, Integer estimateMinutes, List<ParsedTask> subtasks,
            List<ApiError.FieldError> errors) {
        LocalDate date = null;
        if (dueDate != null) {
            try {
                date = LocalDate.parse(dueDate);
            } catch (DateTimeParseException e) {
                errors.add(new ApiError.FieldError(path + ".dueDate", "日付は YYYY-MM-DD で指定してください"));
            }
        }
        LocalTime time = null;
        if (dueTime != null) {
            try {
                time = LocalTime.parse(dueTime);
            } catch (DateTimeParseException e) {
                errors.add(new ApiError.FieldError(path + ".dueTime", "時刻は HH:mm で指定してください"));
            }
            if (dueDate == null) {
                errors.add(new ApiError.FieldError(path + ".dueTime", "時刻だけの期限は設定できません。日付も指定してください"));
            }
        }
        Priority prio = parsePriority(path, priority, errors);
        String cleanMemo = memo == null || memo.isBlank() ? null : memo;
        return new ParsedTask(title.strip(), cleanMemo, date, time, prio, priority != null, Boolean.TRUE.equals(done),
                estimateMinutes, subtasks, false);
    }

    private static Priority parsePriority(String path, String priority, List<ApiError.FieldError> errors) {
        if (priority == null) {
            return Priority.MEDIUM;
        }
        try {
            return Priority.valueOf(priority.strip().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException e) {
            errors.add(new ApiError.FieldError(path + ".priority", "優先度は HIGH / MEDIUM / LOW のどれかです"));
            return Priority.MEDIUM;
        }
    }

    private static LocalDate parseDate(String path, String value, List<ApiError.FieldError> errors) {
        if (value == null) {
            return null;
        }
        try {
            return LocalDate.parse(value);
        } catch (DateTimeParseException e) {
            errors.add(new ApiError.FieldError(path, "日付は YYYY-MM-DD で指定してください"));
            return null;
        }
    }

    // ---- 繰り返しルールの解釈（api-design 9.2） --------------------------------------

    /** 開始日を省略したら今日から。パターンの項目間の決まりはルールの画面（RuleService）と同じ */
    private static List<ParsedRule> parseRules(List<PlanImportRequest.PlanRule> rules, Long areaId, LocalDate today,
            List<ApiError.FieldError> errors) {
        List<ParsedRule> result = new ArrayList<>();
        for (int i = 0; i < rules.size(); i++) {
            PlanImportRequest.PlanRule r = rules.get(i);
            String path = "rules[" + i + "]";
            int errorCount = errors.size();

            Priority priority = parsePriority(path, r.priority(), errors);
            LocalTime dueTime = null;
            if (r.dueTime() != null) {
                try {
                    dueTime = LocalTime.parse(r.dueTime());
                } catch (DateTimeParseException e) {
                    errors.add(new ApiError.FieldError(path + ".dueTime", "時刻は HH:mm で指定してください"));
                }
            }
            LocalDate startDate = r.startDate() == null ? today : parseDate(path + ".startDate", r.startDate(), errors);
            LocalDate endDate = parseDate(path + ".endDate", r.endDate(), errors);
            if (startDate != null && endDate != null && endDate.isBefore(startDate)) {
                errors.add(new ApiError.FieldError(path + ".endDate", "終了日は開始日以降にしてください"));
            }
            PatternDto pattern = parsePattern(path + ".pattern", r.pattern(), errors);

            List<PlanImportRequest.PlanRuleSubtask> subs = r.subtasks() == null ? List.of() : r.subtasks();
            List<RuleRequest.Template> templates = new ArrayList<>();
            for (int j = 0; j < subs.size(); j++) {
                PlanImportRequest.PlanRuleSubtask sub = subs.get(j);
                templates.add(new RuleRequest.Template(sub.title().strip(),
                        parsePriority(path + ".subtasks[" + j + "]", sub.priority(), errors), sub.estimateMinutes()));
            }
            if (errors.size() > errorCount) {
                continue;
            }
            String memo = r.memo() == null || r.memo().isBlank() ? null : r.memo();
            RuleRequest request = new RuleRequest(r.title().strip(), memo, priority, dueTime, pattern, startDate,
                    endDate, true, areaId, r.estimateMinutes(), templates);
            result.add(new ParsedRule(request, new RecurrencePattern(pattern.type(), pattern.daysOfWeek(),
                    pattern.dayOfMonth(), startDate, endDate)));
        }
        return result;
    }

    /** パターンの種類に要らない項目（毎日の曜日など）は捨てる */
    private static PatternDto parsePattern(String path, PlanImportRequest.PlanPattern pattern,
            List<ApiError.FieldError> errors) {
        PatternType type;
        try {
            type = PatternType.valueOf(pattern.type().strip().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException e) {
            errors.add(new ApiError.FieldError(path + ".type", "繰り返しの種類は DAILY / WEEKLY / MONTHLY / MANUAL のどれかです"));
            return null;
        }
        return switch (type) {
            case WEEKLY -> {
                List<String> names = pattern.daysOfWeek() == null ? List.of() : pattern.daysOfWeek();
                if (names.isEmpty()) {
                    errors.add(new ApiError.FieldError(path + ".daysOfWeek", "曜日を1つ以上指定してください"));
                    yield null;
                }
                Set<Weekday> days = EnumSet.noneOf(Weekday.class);
                for (String name : names) {
                    try {
                        days.add(Weekday.valueOf(name == null ? "" : name.strip().toUpperCase(Locale.ROOT)));
                    } catch (IllegalArgumentException e) {
                        errors.add(new ApiError.FieldError(path + ".daysOfWeek",
                                "曜日は MON / TUE / WED / THU / FRI / SAT / SUN で指定してください"));
                        yield null;
                    }
                }
                yield new PatternDto(type, days, null);
            }
            case MONTHLY -> {
                Integer day = pattern.dayOfMonth();
                if (day == null || (day != RecurrencePattern.LAST_DAY && (day < 1 || day > 31))) {
                    errors.add(new ApiError.FieldError(path + ".dayOfMonth", "日付は1〜31、末日は -1 で指定してください"));
                    yield null;
                }
                yield new PatternDto(type, null, day);
            }
            case DAILY, MANUAL -> new PatternDto(type, null, null);
        };
    }
}
