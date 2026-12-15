package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestEntryReadingState(t *testing.T) {
	const article = `{"id":7,"content":"Article"}`
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/oauth/v2/token":
			fmt.Fprint(w, `{"access_token":"mock","expires_in":3600}`)
		case r.Method == "GET" && r.URL.Path == "/api/entries.json":
			fmt.Fprint(w, `{"_embedded":{"items":[`+article+`,{"id":8}]}}`)
		default:
			fmt.Fprint(w, article)
		}
	}))
	defer upstream.Close()
	srv := New(Config{WallabagURL: upstream.URL, DataDir: t.TempDir()})
	request := func(method, path, body string, result any) {
		t.Helper()
		w := httptest.NewRecorder()
		srv.Handler.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
		if w.Code >= 300 {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body)
		}
		if result != nil {
			if err := json.Unmarshal(w.Body.Bytes(), result); err != nil {
				t.Fatal(err)
			}
		}
	}
	request("POST", "/api/entries/7/progress", `{"progress":0.45}`, nil)
	request("POST", "/api/entries/7/notes", `{"start":0,"end":3,"quote":"Art","body":"Hello"}`, nil)

	var list struct{ Items []entry }
	request("GET", "/api/entries", "", &list)
	if len(list.Items) != 2 || list.Items[1].Progress != 0 || list.Items[1].NoteCount != 0 {
		t.Fatalf("unexpected list: %+v", list.Items)
	}
	var created, patched, full entry
	request("POST", "/api/entries", `{"url":"https://example.com"}`, &created)
	request("PATCH", "/api/entries/7", `{"starred":1}`, &patched)
	request("GET", "/api/entries/7", "", &full)
	for name, e := range map[string]entry{"list": list.Items[0], "create": created, "patch": patched, "full": full} {
		if e.Progress != 0.45 || e.NoteCount != 1 {
			t.Errorf("%s missing reading state: %+v", name, e)
		}
		if name == "full" && (e.Content != "Article" || len(e.Notes) != 1) {
			t.Errorf("incomplete reader entry: %+v", e)
		}
		if name != "full" && (e.Content != "" || len(e.Notes) != 0) {
			t.Errorf("%s included full article or notes: %+v", name, e)
		}
	}
}
