// 영어 사전: 두 화면이 함께 쓰는 말(기본 방·캐릭터 이름, 상태, 허브 오류). 키는 화면에 쓰인 한국어 그대로
I18N.add({
  // 기본 방 이름·설명(허브 기본 설정)
  "자료실": "Library", "개발실": "Dev room", "서버실": "Server room", "정보검색실": "Search room",
  "회의실": "Meeting room", "내 자리": "My desk", "라운지": "Lounge",
  "파일 읽기 · 검색": "Reading files · search", "코드 작성 · 수정": "Writing · editing code",
  "명령 실행 · git": "Running commands · git", "웹 · 외부 도구": "Web · external tools",
  "계획 · 할 일 · 스킬": "Planning · todos · skills", "질문 · 에이전트 호출": "Questions · launching agents",
  "쉬는 중": "Taking a break",
  // 기본 캐릭터 이름과 '나'
  "여우": "Fox", "고양이": "Cat", "곰": "Bear", "판다": "Panda", "펭귄": "Penguin", "부엉이": "Owl",
  "개구리": "Frog", "호랑이": "Tiger", "토끼": "Rabbit", "로봇": "Robot", "코알라": "Koala",
  "원숭이": "Monkey", "병아리": "Chick", "나": "Me",
  // 상태
  "근무": "Working", "고민": "Thinking", "막힘": "Stuck", "대기": "Waiting", "승인": "Approval", "휴식": "Idle",
  "작업 중": "Working", "생각 중": "Thinking",
  // 시간 꼬리말(agoSpan 의 뒤에 붙는 말)
  " 전": " ago", "째": "", " 뒤": "",
  // 허브 오류(detail 그대로 보여 줄 때)
  "이미지는 2MB 이하여야 한다": "Images must be 2 MB or smaller",
  "PNG·JPG·GIF·WEBP 만 받는다": "Only PNG, JPG, GIF and WEBP are accepted",
  "토큰이 필요하다(OFFICE_TOKEN)": "A token is required (OFFICE_TOKEN)",
  "메시지 보내기는 허브에 OFFICE_TOKEN 을 정해야 쓸 수 있다": "Messaging needs OFFICE_TOKEN set on the hub",
  "관리 화면에서 '대시보드에서 메시지 보내기'가 꺼져 있다": "'Send messages from the dashboard' is off in the admin page",
  "관리 화면에서 '대시보드에서 승인'이 꺼져 있다": "'Approve from the dashboard' is off in the admin page",
  "그 세션이 지금 보이지 않는다": "That session is not visible right now",
  "그 요청이 없다": "That request no longer exists",
  "그 컴퓨터의 수집기가 메시지를 받지 않는다(CLAUDE_OFFICE_MESSAGES 꺼짐·Windows·수신함 없음)":
    "That computer's collector does not accept messages (CLAUDE_OFFICE_MESSAGES off, Windows, or no inbox)",
  "캐릭터가 쓰고 있는 이미지다": "A character is using this image",
  "걷기 이미지는 방향마다 4장까지다": "Up to 4 walking images per direction",
  "캐릭터 id가 겹친다": "Duplicate character id",
  "연결 실패": "Connection failed",
  "AI로 정리": "Sort with AI",
  "정리하는 중 {d}/{n}": "Sorting {d}/{n}",
  "프로젝트 이름과 세션 제목·할 일 제목이 Anthropic 으로 전송되고, 허브 컴퓨터에 로그인된 Claude 구독 사용량이 조금 듭니다. 정리할까요?": "Project names, session titles and to-do titles are sent to Anthropic, and this uses a little of the Claude subscription signed in on the hub computer. Sort now?",
  "허브 컴퓨터에서 Claude CLI 를 찾지 못했다(OFFICE_CLAUDE_BIN 으로 위치를 알려 줄 수 있다)": "Claude CLI was not found on the hub computer (set OFFICE_CLAUDE_BIN to point to it)",
  "허브 컴퓨터에서 Claude CLI 를 찾지 못했다": "Claude CLI was not found on the hub computer",
  "이미 정리하는 중이다": "Already sorting",
  "AI 응답이 3분 안에 오지 않아 멈췄다. 이미 정리된 것은 저장됐다": "The AI did not answer within 3 minutes, so it stopped. What was already sorted is saved",
  "Claude CLI 로그인이 필요하다 — 허브 컴퓨터에서 claude 로 로그인하거나, 허브 .env 의 OFFICE_CLAUDE_CONFIG_DIR 에 로그인된 설정 폴더를 적는다": "Claude CLI needs a login — sign in with claude on the hub computer, or set OFFICE_CLAUDE_CONFIG_DIR in the hub's .env to a signed-in config folder",
  "묶음을 만들지 못했다. 다시 시도해 보세요": "Could not make groups. Please try again",
});
