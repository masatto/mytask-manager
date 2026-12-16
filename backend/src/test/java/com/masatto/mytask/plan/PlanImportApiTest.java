package com.masatto.mytask.plan;

import static org.hamcrest.Matchers.contains;
import static org.hamcrest.Matchers.containsInAnyOrder;
import static org.hamcrest.Matchers.hasSize;
import static org.hamcrest.Matchers.nullValue;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.transaction.annotation.Transactional;

import com.jayway.jsonpath.JsonPath;
import com.masatto.mytask.MutableClock;
import com.masatto.mytask.TestClockConfig;

/** Phase 14：計画の取り込み（api-design 9章） */
@SpringBootTest
@AutoConfigureMockMvc
@Import(TestClockConfig.class)
@Transactional
class PlanImportApiTest {

    @Autowired
    MockMvc mockMvc;

    @Autowired
    MutableClock clock;

    @BeforeEach
    void resetClock() {
        clock.set(TestClockConfig.NOW);
    }

    private ResultActions importPlan(String json, boolean dryRun) throws Exception {
        return mockMvc.perform(post("/api/plan-import").param("dryRun", String.valueOf(dryRun))
                .contentType(MediaType.APPLICATION_JSON).content(json));
    }

    private long createArea() throws Exception {
        String body = mockMvc.perform(post("/api/areas").contentType(MediaType.APPLICATION_JSON)
                .content("{\"name\":\"Study\",\"color\":\"orange\"}"))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        return ((Number) JsonPath.read(body, "$.id")).longValue();
    }

    private static final String PLAN = """
            {"tasks":[
              {"title":"Step1: 準備","memo":"目安 2h","dueDate":"2026-10-15","dueTime":"10:00","priority":"HIGH",
               "subtasks":[{"title":"環境を作る","done":true},{"title":"型を書く"}]},
              {"title":"Step2: 実装","dueDate":"2026-10-16","subtasks":[{"title":"APIを書く"}]}
            ]}
            """;

    @Test
    void dryRunは登録せずに内容を返す() throws Exception {
        importPlan(PLAN, true)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.created").value(2))
                .andExpect(jsonPath("$.skipped").value(0))
                .andExpect(jsonPath("$.tasks[0].action").value("CREATE"))
                .andExpect(jsonPath("$.tasks[0].id").value(nullValue()))
                .andExpect(jsonPath("$.tasks[0].dueTime").value("10:00"))
                .andExpect(jsonPath("$.tasks[0].priority").value("HIGH"))
                .andExpect(jsonPath("$.tasks[0].subtasks[*].title", contains("環境を作る", "型を書く")))
                .andExpect(jsonPath("$.tasks[0].subtasks[0].done").value(true));
        mockMvc.perform(get("/api/tasks/search").param("q", "Step"))
                .andExpect(jsonPath("$.items", hasSize(0)));
    }

    @Test
    void 親とサブタスクを登録しエリアと状態を反映する() throws Exception {
        long area = createArea();
        String body = importPlan(PLAN.replace("{\"tasks\"", "{\"areaId\":" + area + ",\"tasks\""), false)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.created").value(2))
                .andReturn().getResponse().getContentAsString();
        long first = ((Number) JsonPath.read(body, "$.tasks[0].id")).longValue();

        // 完了のサブタスクがあるので親は進行中。サブタスクも親と同じエリアに入る
        mockMvc.perform(get("/api/tasks/{id}", first))
                .andExpect(jsonPath("$.status").value("IN_PROGRESS"))
                .andExpect(jsonPath("$.areaId").value(area))
                .andExpect(jsonPath("$.memo").value("目安 2h"))
                .andExpect(jsonPath("$.dueDate").value("2026-10-15"))
                .andExpect(jsonPath("$.subtasks[*].status", contains("DONE", "TODO")))
                .andExpect(jsonPath("$.subtasks[*].areaId", contains((int) area, (int) area)));
    }

    @Test
    void 目安時間を親とサブタスクに登録する() throws Exception {
        String body = importPlan("""
                {"tasks":[{"title":"Step1","estimateMinutes":480,
                  "subtasks":[{"title":"読む","estimateMinutes":90},{"title":"書く"}]}]}
                """, false)
                .andExpect(jsonPath("$.tasks[0].estimateMinutes").value(480))
                .andExpect(jsonPath("$.tasks[0].subtasks[0].estimateMinutes").value(90))
                .andReturn().getResponse().getContentAsString();
        long id = ((Number) JsonPath.read(body, "$.tasks[0].id")).longValue();

        mockMvc.perform(get("/api/tasks/{id}", id))
                .andExpect(jsonPath("$.estimateMinutes").value(480))
                .andExpect(jsonPath("$.subtasks[0].estimateMinutes").value(90))
                .andExpect(jsonPath("$.subtasks[1].estimateMinutes").value(nullValue()));
    }

    @Test
    void 目安時間が範囲外なら項目ごとに400() throws Exception {
        importPlan("""
                {"tasks":[{"title":"Step1","estimateMinutes":0,"subtasks":[{"title":"読む","estimateMinutes":10000}]}]}
                """, false)
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.fieldErrors[*].field",
                        containsInAnyOrder("tasks[0].estimateMinutes", "tasks[0].subtasks[0].estimateMinutes")));
    }

    @Test
    void 完了の親はサブタスクもすべて完了にする() throws Exception {
        String body = importPlan("""
                {"tasks":[{"title":"終わった作業","done":true,"subtasks":[{"title":"a"},{"title":"b"}]}]}
                """, false).andExpect(status().isOk()).andReturn().getResponse().getContentAsString();
        long id = ((Number) JsonPath.read(body, "$.tasks[0].id")).longValue();
        mockMvc.perform(get("/api/tasks/{id}", id))
                .andExpect(jsonPath("$.status").value("DONE"))
                .andExpect(jsonPath("$.subtasks[*].status", contains("DONE", "DONE")));
    }

    @Test
    void 同じタイトルの親タスクがあれば飛ばす() throws Exception {
        importPlan(PLAN, false).andExpect(status().isOk());
        importPlan(PLAN, true)
                .andExpect(jsonPath("$.created").value(0))
                .andExpect(jsonPath("$.skipped").value(2))
                .andExpect(jsonPath("$.tasks[*].action", contains("SKIP_DUPLICATE", "SKIP_DUPLICATE")));
        importPlan(PLAN, false).andExpect(jsonPath("$.created").value(0));
        mockMvc.perform(get("/api/tasks/search").param("q", "Step"))
                .andExpect(jsonPath("$.items", hasSize(2)));
    }

    @Test
    void 計画の中で同じタイトルが重なったら2件目を飛ばす() throws Exception {
        importPlan("""
                {"tasks":[{"title":"同じ"},{"title":" 同じ "}]}
                """, true)
                .andExpect(jsonPath("$.tasks[*].action", contains("CREATE", "SKIP_DUPLICATE")));
    }

    @Test
    void 誤りは項目ごとにまとめて返し何も登録しない() throws Exception {
        importPlan("""
                {"tasks":[
                  {"title":"正しい"},
                  {"title":"誤り","dueDate":"10/20","dueTime":"25:00","priority":"URGENT",
                   "subtasks":[{"title":""},{"title":"時刻だけ","dueTime":"09:00"}]}
                ]}
                """, false)
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("VALIDATION_ERROR"))
                .andExpect(jsonPath("$.fieldErrors[*].field", containsInAnyOrder(
                        "tasks[1].subtasks[0].title")));
        // Bean Validation を通ったあとの解釈エラー
        importPlan("""
                {"tasks":[{"title":"誤り","dueDate":"10/20","dueTime":"25:00","priority":"URGENT",
                  "subtasks":[{"title":"時刻だけ","dueTime":"09:00"}]}]}
                """, false)
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.fieldErrors[*].field", containsInAnyOrder(
                        "tasks[0].dueDate", "tasks[0].dueTime", "tasks[0].priority",
                        "tasks[0].subtasks[0].dueTime")));
        mockMvc.perform(get("/api/tasks/search").param("q", "正しい"))
                .andExpect(jsonPath("$.items", hasSize(0)));
    }

    @Test
    void タスクが空やエリアが無いときは400() throws Exception {
        importPlan("{\"tasks\":[]}", true)
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.fieldErrors[0].field").value("tasks"));
        importPlan("{\"tasks\":[],\"rules\":[]}", true)
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.fieldErrors[0].field").value("tasks"));
        importPlan("{\"areaId\":9999,\"tasks\":[{\"title\":\"a\"}]}", true)
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.fieldErrors[0].field").value("areaId"));
    }

    // ---- 繰り返しルール（api-design 9.2） ----------------------------------------------

    /** 今日（テストの時計）は 2026-10-14（水） */
    private static final String RULES = """
            {"rules":[
              {"title":"週次レポート","memo":"金曜の夕方に","priority":"high","dueTime":"17:00",
               "pattern":{"type":"WEEKLY","daysOfWeek":["FRI","MON"]},"estimateMinutes":60,
               "subtasks":[{"title":"数字を集める","estimateMinutes":30},{"title":"送る","priority":"LOW"}]},
              {"title":"毎朝のメール確認","pattern":{"type":"DAILY","daysOfWeek":["MON"],"dayOfMonth":5}},
              {"title":"月末の締め","pattern":{"type":"MONTHLY","dayOfMonth":-1},"startDate":"2026-11-01","endDate":"2027-03-31"},
              {"title":"棚卸し","pattern":{"type":"manual"}}
            ]}
            """;

    @Test
    void 繰り返しはdryRunでは登録せず次の発生日を返す() throws Exception {
        importPlan(RULES, true)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.created").value(0))
                .andExpect(jsonPath("$.tasks", hasSize(0)))
                .andExpect(jsonPath("$.rulesCreated").value(4))
                .andExpect(jsonPath("$.rulesSkipped").value(0))
                .andExpect(jsonPath("$.rules[0].action").value("CREATE"))
                .andExpect(jsonPath("$.rules[0].id").value(nullValue()))
                .andExpect(jsonPath("$.rules[0].priority").value("HIGH"))
                .andExpect(jsonPath("$.rules[0].dueTime").value("17:00"))
                .andExpect(jsonPath("$.rules[0].startDate").value("2026-10-14"))
                .andExpect(jsonPath("$.rules[0].pattern.daysOfWeek", contains("MON", "FRI")))
                .andExpect(jsonPath("$.rules[0].subtasks[*].title", contains("数字を集める", "送る")))
                .andExpect(jsonPath("$.rules[0].nextDates", contains("2026-10-16", "2026-10-19", "2026-10-23")))
                // 毎日に曜日や日付が付いていても捨てる
                .andExpect(jsonPath("$.rules[1].pattern.daysOfWeek").value(nullValue()))
                .andExpect(jsonPath("$.rules[1].pattern.dayOfMonth").value(nullValue()))
                .andExpect(jsonPath("$.rules[1].nextDates", contains("2026-10-14", "2026-10-15", "2026-10-16")))
                .andExpect(jsonPath("$.rules[2].nextDates", contains("2026-11-30", "2026-12-31", "2027-01-31")))
                .andExpect(jsonPath("$.rules[3].nextDates", hasSize(0)));
        mockMvc.perform(get("/api/rules")).andExpect(jsonPath("$.items", hasSize(0)));
    }

    @Test
    void 繰り返しを登録しエリアを付け今日の回をすぐ作る() throws Exception {
        long areaId = createArea();
        importPlan(RULES.replace("{\"rules\"", "{\"areaId\":" + areaId + ",\"rules\""), false)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.rulesCreated").value(4))
                .andExpect(jsonPath("$.rules[0].id").isNumber());
        mockMvc.perform(get("/api/rules"))
                .andExpect(jsonPath("$.items", hasSize(4)))
                .andExpect(jsonPath("$.items[*].areaId", contains((int) areaId, (int) areaId, (int) areaId, (int) areaId)))
                .andExpect(jsonPath("$.items[0].active").value(true))
                .andExpect(jsonPath("$.items[0].memo").value("金曜の夕方に"))
                .andExpect(jsonPath("$.items[0].estimateMinutes").value(60))
                .andExpect(jsonPath("$.items[0].subtaskTemplates[*].priority", contains("MEDIUM", "LOW")))
                .andExpect(jsonPath("$.items[0].subtaskTemplates[0].estimateMinutes").value(30));
        // 毎日のルールは今日が発生日なので、今日の回がすぐに作られる
        mockMvc.perform(get("/api/tasks").param("view", "today"))
                .andExpect(jsonPath("$.items[*].task.title", contains("毎朝のメール確認")));
    }

    @Test
    void タスクと繰り返しを一緒に取り込める() throws Exception {
        importPlan("""
                {"tasks":[{"title":"Step1: 準備"}],
                 "rules":[{"title":"日報","pattern":{"type":"WEEKLY","daysOfWeek":["MON","TUE","WED","THU","FRI"]}}]}
                """, false)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.created").value(1))
                .andExpect(jsonPath("$.rulesCreated").value(1));
    }

    @Test
    void 同じタイトルの繰り返しがあれば飛ばす() throws Exception {
        importPlan(RULES, false).andExpect(status().isOk());
        importPlan("""
                {"rules":[
                  {"title":"週次レポート","pattern":{"type":"DAILY"}},
                  {"title":"新しい習慣","pattern":{"type":"DAILY"}},
                  {"title":"新しい習慣","pattern":{"type":"DAILY"}}
                ]}
                """, false)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.rulesCreated").value(1))
                .andExpect(jsonPath("$.rulesSkipped").value(2))
                .andExpect(jsonPath("$.rules[*].action", contains("SKIP_DUPLICATE", "CREATE", "SKIP_DUPLICATE")));
        mockMvc.perform(get("/api/rules")).andExpect(jsonPath("$.items", hasSize(5)));
    }

    @Test
    void 繰り返しの誤りは項目ごとにまとめて返し何も登録しない() throws Exception {
        importPlan("""
                {"tasks":[{"title":"正しいタスク"}],
                 "rules":[
                   {"title":"正しい","pattern":{"type":"DAILY"}},
                   {"title":"","pattern":{"type":"DAILY"}},
                   {"title":"パターンなし"},
                   {"title":"ひな形が多い","pattern":{"type":"DAILY"},"subtasks":[%s]}
                 ]}
                """.formatted(String.join(",", java.util.Collections.nCopies(21, "{\"title\":\"x\"}"))), false)
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.fieldErrors[*].field", containsInAnyOrder(
                        "rules[1].title", "rules[2].pattern", "rules[3].subtasks")));
        // Bean Validation を通ったあとの解釈エラー
        importPlan("""
                {"tasks":[{"title":"正しいタスク"}],
                 "rules":[
                   {"title":"種類","pattern":{"type":"YEARLY"}},
                   {"title":"曜日なし","pattern":{"type":"WEEKLY","daysOfWeek":[]}},
                   {"title":"曜日誤り","pattern":{"type":"WEEKLY","daysOfWeek":["MON","月"]}},
                   {"title":"日付なし","pattern":{"type":"MONTHLY"}},
                   {"title":"日付誤り","pattern":{"type":"MONTHLY","dayOfMonth":32}},
                   {"title":"期間","pattern":{"type":"DAILY"},"startDate":"2026-11-01","endDate":"2026-10-01",
                    "dueTime":"25:00","priority":"URGENT","subtasks":[{"title":"a","priority":"?"}]},
                   {"title":"開始日","pattern":{"type":"DAILY"},"startDate":"11/1"}
                 ]}
                """, false)
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.fieldErrors[*].field", containsInAnyOrder(
                        "rules[0].pattern.type", "rules[1].pattern.daysOfWeek", "rules[2].pattern.daysOfWeek",
                        "rules[3].pattern.dayOfMonth", "rules[4].pattern.dayOfMonth",
                        "rules[5].endDate", "rules[5].dueTime", "rules[5].priority", "rules[5].subtasks[0].priority",
                        "rules[6].startDate")));
        mockMvc.perform(get("/api/rules")).andExpect(jsonPath("$.items", hasSize(0)));
        mockMvc.perform(get("/api/tasks/search").param("q", "正しいタスク"))
                .andExpect(jsonPath("$.items", hasSize(0)));
    }
}
