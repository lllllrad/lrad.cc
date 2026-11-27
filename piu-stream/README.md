# PIU Stream

Pump It Up **PHOENIX 2** 방송용 신청곡 대기열. 방송 게임이나 현재 재생 곡과 연동하지 않는다.

## 설치와 실행

Linux 서버에 [mise](https://mise.jdx.dev/)를 설치한 뒤 `piu-stream`에서 실행한다. Node.js, pnpm, just 버전은 `mise.toml`로 고정한다.

```sh
mise trust
mise install
mise exec -- just install
mise exec -- just build
mise exec -- just start
```

`mise exec -- just`는 명령 목록을 보여 준다. `mise exec -- just stop`, `mise exec -- just restart`, `mise exec -- just test`도 지원한다. 백그라운드 서비스 로그는 `.run/server.log`에 있다. `mise exec -- just dev`는 새로 빌드하고 서버를 포그라운드에서 실행한다.

다른 주소에 바인딩하려면 `mise exec -- just start 0.0.0.0`처럼 호스트를 넘긴다. `restart`도 같은 인자를 받는다. `0.0.0.0`은 모든 IPv4 인터페이스에서 연결을 받으므로 같은 서버의 Cloudflare Tunnel만 쓴다면 기본 루프백 주소를 유지한다.

기본 원본 주소는 `http://127.0.0.1:8787`이다. Cloudflare Tunnel의 공개 호스트를 이 HTTP 서비스에 연결하고 **공개 HTTPS 주소의 `/control`**에서 관리 화면을 연다. 같은 서버의 루프백을 통해 연결하는 Cloudflare Tunnel에서는 `TRUST_CLOUDFLARE=1 mise exec -- just start`로 실행해야 실제 시청자 IP로 신청자 번호와 제출 제한을 구분한다. `/api/*`에 응답 캐싱을 강제하지 않는다.

## 방송 시작

1. 방송 PC의 OBS 브라우저 소스에 공개 HTTPS 주소 뒤에 `/o/`를 붙인 고정 주소를 한 번만 설정한다. 소스를 열면 조작 없이 8자리 OTP가 표시된다. 세션마다 주소를 바꿀 필요는 없다.
2. **송출 전에** 노트북에서 `/control`을 열고 방송 이름(slug)과 미리보기의 OTP를 입력해 세션을 만들고 연결한다. 연결 전에는 OTP가 5분마다 바뀐다. OTP가 사라진 뒤 오버레이를 방송 화면에 올린다.
3. 관리 화면에서 신청 가능한 플레이 모드, 레벨 범위와 프리미엄·STEAM LINK 허용 여부를 고른다. 변경은 이후 신청에만 적용된다. CO-OP의 숫자는 인원수이므로 레벨 범위를 적용하지 않는다.
4. 시청자는 루트(`/`)에서 진행 중인 방송을 선택하거나 OBS 하단의 `/s/<slug>`로 바로 들어갈 수 있다. 로그인 없이 곡과 채보를 검색하고 난이도로 거를 수 있다. 접수된 곡은 승인 없이 대기열에 바로 들어가며, 처리한 곡은 관리 화면에서 삭제한다.
5. 관리 화면의 **OBS 대기열 배치**에서 행(1~12)과 열(1~5)을 저장하고, 미리보기에서 대기열을 끌어 위치와 크기를 조정한다. OBS는 스크롤 없이 앞에서부터 `행 × 열`개의 곡을 표시한다. 나머지는 `+N`으로 표시되며 앞 곡을 삭제하면 다음 곡이 나타난다. 긴 제목만 줄어들고 난이도와 신청자 번호는 한 줄로 유지된다.

신청자 번호는 방송 세션별로 `#1`부터 할당한다. 같은 IP에서 보낸 신청은 번호가 같으며, 같은 네트워크에서 공인 IP를 공유하는 시청자도 같은 번호를 받는다. IP 주소는 화면에 표시하지 않는다.

다른 컴퓨터에서 같은 세션을 관리하려면 연결된 관리 화면에서 **관리 OTP 발급**을 누른다. 다른 컴퓨터에서 `/control`을 열고 **기존 세션 연결**을 선택해 방송 슬러그와 8자리 OTP를 입력한 뒤, 기존 화면에서 **연결 승인**을 누른다. OTP는 5분 동안 한 번만 쓸 수 있으며, 승인 전에는 관리 권한이 없다.

OBS 연결이 끊겨도 관리 창이 열려 있으면 세션은 유지된다. **송출 전에** 같은 OBS 소스를 다시 열고, 새로 표시된 8자리 OTP를 관리 화면의 **OBS 오버레이 다시 연결**에 입력한다. 신청 대기열·범위·배치와 공개 신청 주소는 그대로 유지된다. 마지막 관리 창을 닫거나 서버를 재시작하면 세션은 삭제된다.

세션 종료 뒤 기존 오버레이에는 새 OTP가 자동으로 나타나지 않는다. 다음 방송을 시작할 때 송출 전에 같은 OBS 소스를 다시 열거나 새로고침한다.

## 곡 데이터

[Pumpout PHOENIX 2 v1.03.0 데이터베이스](https://github.com/aaaaaa2493/pumpout-db-updates/releases/tag/Phoenix-2-1.03)의 [고정 스냅샷](https://raw.githubusercontent.com/aaaaaa2493/pumpout-db-updates/29ee8fb8332fcb8350b0e5778662e436458edacf/db/pumpout-phoenix-2-1.03.db)에서 곡명, 아티스트, 채보, 접근 제한 메타데이터만 가져왔다. 음원·이미지는 포함하지 않으며, PHOENIX 2 이외의 버전은 지원하지 않는다.

수록곡 686개와 고유한 곡·채보 조합 5,763개를 포함한다. 캐비닛별 실제 해금 상태는 확인하지 않는다. 고정 스냅샷에서 목록을 재생성하려면 `python3 scripts/import-catalog.py /path/to/pumpout-phoenix-2-1.03.db > src/phoenix2.json`을 실행한다.
