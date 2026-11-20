package server

import (
	"encoding/xml"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func TestRSSFeed(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth/v2/token":
			fmt.Fprint(w, `{"access_token":"mock","expires_in":3600}`)
		case "/api/entries.json":
			const query = "detail=metadata&order=desc&page=1&perPage=50&sort=created"
			if r.URL.Query().Encode() != query {
				t.Errorf("feed query = %s, want %s", r.URL.RawQuery, query)
			}
			fmt.Fprint(w, `{"_embedded":{"items":[
				{"id":2,"title":"Coffee & code <today>","url":"https://example.com/article?a=1&b=2",
				 "is_archived":1,"created_at":"2026-11-20T13:02:03+0200","updated_at":"2026-11-21T13:02:03+0200",
				 "content":"full article body"},
				{"id":1,"title":"Imported article"}
			]}}`)
		default:
			t.Errorf("unexpected upstream path %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()
	srv := New(Config{WallabagURL: upstream.URL, DataDir: t.TempDir()})
	req := httptest.NewRequest(http.MethodGet, "http://pouch.example/rss.xml", nil)
	req.Header.Set("X-Forwarded-Proto", "https")
	res := httptest.NewRecorder()
	srv.Handler.ServeHTTP(res, req)
	if res.Code != http.StatusOK || res.Header().Get("Content-Type") != "application/rss+xml; charset=utf-8" {
		t.Fatalf("feed response = %d %q, want RSS with status 200", res.Code, res.Header().Get("Content-Type"))
	}
	var feed rssFeed
	if err := xml.Unmarshal(res.Body.Bytes(), &feed); err != nil {
		t.Fatalf("decode RSS: %v", err)
	}
	if feed.Version != "2.0" || feed.Channel.Link != "https://pouch.example/" {
		t.Errorf("incorrect RSS version or channel link: %+v", feed)
	}
	want := []rssItem{
		{
			Title:   "Coffee & code <today>",
			Link:    "https://example.com/article?a=1&b=2",
			GUID:    "https://pouch.example/#/read/2",
			PubDate: "Fri, 20 Nov 2026 11:02:03 +0000",
		},
		{
			Title: "Imported article",
			Link:  "https://pouch.example/#/read/1",
			GUID:  "https://pouch.example/#/read/1",
		},
	}
	if !slices.Equal(feed.Channel.Items, want) {
		t.Errorf("feed items = %+v, want %+v", feed.Channel.Items, want)
	}
	if strings.Contains(res.Body.String(), "full article body") {
		t.Error("feed included article content")
	}
}
