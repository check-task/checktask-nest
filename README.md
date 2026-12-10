# :sparkles: Check Task Back-End :sparkles:

채택(Check Task)은 개인·팀 과제와 세부 과제를 관리하고, 과제별 자료·회의록을 공유하며 마감 알림을 받을 수 있는 서비스입니다. 이 저장소는 채택의 NestJS 백엔드입니다.

## Team
|<img width="250" height="250" alt="KakaoTalk_Photo_2026-10-04-16-43-41" src="https://github.com/user-attachments/assets/b355519c-f61b-43a3-9566-de0a74908fe4" /> |<img width="250" height="250" alt="image" src="https://github.com/user-attachments/assets/38c7fdaa-2ca7-4421-a34c-7bbc93ce0ba1" />|<img width="250" height="250" alt="image" src="https://github.com/user-attachments/assets/fd09a935-a8ee-40eb-87ea-c2170c753e14" />|<img width="250" height="250" alt="image" src="https://github.com/user-attachments/assets/a31dffc4-7508-45ee-8842-e15b6e9ed317" />|
|:-:|:-:|:-:|:-:|
| [송월/김민지](https://github.com/songwol38) | [소리/오소윤](https://github.com/soyun0318) | [우변/양우영](https://github.com/yangwooyoung123) | [페이커/선준우](https://github.com/junu999) |
| **Back-End (팀장)** | **Back-End** | **Back-End** | **Back-End** |
| 백엔드 총괄 및 PM<br/>초기 세팅<br/>auth 도메인 | Task 도메인<br/>컨벤션 작성 | User, Rreference 도메인 | 로그인 기능 구현<br/>운영 환경 구성 | Alarm 도메인<br/>오류 코드 작성 |

## ⚙️ 시스템 구성도

```mermaid
flowchart LR
    User["사용자 브라우저"]
    Web["프론트엔드<br/>Next.js · TypeScript · Panda CSS"]
    S3["Amazon S3<br/>이미지 · 과제 첨부파일"]

    subgraph Docker["컨테이너 실행 환경"]
        API["NestJS API 컨테이너<br/>인증 · 과제 · 자료 · 알림"]
        SQL[("MySQL 컨테이너<br/>서비스 데이터")]
        Redis[("Redis 컨테이너<br/>이메일 인증 상태 · 스케줄러 잠금")]
    end

    FCM["Firebase Cloud Messaging"]
    OAuth["Kakao · Apple"]
    Mail["SMTP 메일 서버"]

    User -->|"웹 UI"| Web
    Web -->|"REST API /api/v1"| API
    API -->|"서비스 데이터 조회·저장"| SQL
    API -->|"인증 상태 조회·저장 · 잠금 획득"| Redis
    User -->|"Presigned URL로 파일 업로드·조회"| S3
    API -->|"Presigned URL 발급 · 객체 관리"| S3
    API -->|"마감·과제 푸시 발송"| FCM
    API -->|"소셜 로그인 연동"| OAuth
    API -->|"이메일 인증 코드 발송"| Mail
```

구성도는 MySQL·Redis·NestJS를 컨테이너로 실행하는 전체 서비스 구성을 보여줍니다. 이 체크아웃의 TypeORM 설정과 아래 실행 명령은 PostgreSQL 기준입니다.

## 🛠 Backend Tech Stack

### 🔧 기술 스택

| 구분 | 기술 | 용도 |
| :--- | :--- | :--- |
| 언어 · 런타임 | TypeScript, Node.js | 백엔드 애플리케이션 실행 |
| 프레임워크 | NestJS, Express 어댑터 | 기능별 모듈과 REST API 구성 |
| ORM · 로컬 DB | TypeORM, PostgreSQL | 엔티티 매핑, 트랜잭션, 스키마 마이그레이션 |
| 인메모리 저장소 | Redis, ioredis | 이메일 인증 상태 관리, 마감 알림 작업 잠금 |
| 인증 | Passport, JWT, Kakao·Apple OAuth | API 인증, 토큰 발급·재발급, 소셜 로그인 |
| 객체 스토리지 | Amazon S3, AWS SDK | 이미지·첨부파일 저장, 업로드·조회용 Presigned URL 발급 |
| 알림 · 메일 | Firebase Admin SDK, Nodemailer | FCM 푸시와 이메일 인증 코드 발송 |
| API 문서 · 품질 | Swagger, Vitest, oxlint | API 명세, 단위 테스트, 정적 검사 |

### 🏗 Service Architecture Flow

1. 브라우저에서 실행되는 Next.js 프론트엔드가 `/api/v1` REST API를 호출합니다.
2. NestJS는 보호된 엔드포인트의 JWT를 검증하고, 요청 DTO를 검증·변환한 뒤 도메인 서비스에 처리를 위임합니다.
3. 도메인 서비스는 사용자·과제·자료·알림 데이터를 DB에 저장하고, 만료 시간이 있는 이메일 인증 상태를 Redis에서 관리합니다.
4. 클라이언트는 API에서 받은 Presigned URL로 S3에 파일을 직접 업로드합니다. 과제 자료나 프로필을 등록하는 API에는 업로드한 파일의 객체 키를 전달합니다.
5. 알림 스케줄러는 5분마다 실행되며 Redis 잠금을 획득한 인스턴스가 마감 알림을 처리해 FCM으로 발송합니다.

[코드 아키텍처 상세](docs/ARCHITECTURE.md)

## 📁 시스템 디렉토리 구조

```text
checktask-nest/
├── .github/                # 이슈·PR 템플릿
├── docs/                   # 아키텍처, 공용 모듈, 협업 규칙
├── src/
│   ├── auth/               # 로그인, 이메일 인증, 계정 관리
│   ├── users/              # 내 정보, 프로필
│   ├── folders/            # 과제 폴더
│   ├── tasks/              # 과제, 세부 과제, 팀원
│   ├── comments/           # 댓글 엔티티
│   ├── references/         # 자료, 커뮤니케이션, 회의록
│   ├── alarms/             # 알림 API와 마감 스케줄러
│   ├── health/             # 헬스 체크
│   ├── common/             # 인증, DB·마이그레이션, Redis, S3, FCM, 메일, 공통 응답
│   ├── app.module.ts       # 루트 모듈 및 도메인 모듈 등록
│   └── main.ts             # 서버 부팅, 전역 인증·요청·응답 처리, Swagger 설정
├── test/unit/              # 단위 테스트
├── .env.example            # 환경 변수 템플릿
├── ecosystem.config.cjs    # PM2 클러스터 실행 설정
└── package.json
```

## ⚙️ 프로젝트 실행 방법

### 1️⃣ 의존성 설치

```bash
npm ci
```

### 2️⃣ 환경 변수 설정 (.env)

[.env.example](.env.example)을 `.env`로 복사합니다. 실행 중인 PostgreSQL과 Redis의 접속 정보, JWT 서명 키, S3·Firebase·메일 설정을 입력합니다. Kakao·Apple 로그인에 필요한 변수와 운영 Swagger 계정도 같은 파일에서 설정할 수 있습니다.

[환경 변수 상세](docs/COMMON.md#환경-변수)

### 3️⃣ TypeORM 마이그레이션

```bash
npm run build
npm run migration:run
```

### 4️⃣ 개발 서버 실행

```bash
npm run start:dev
```

기본 포트는 `8000`입니다. 서버 상태는 `GET /api/v1/health`, Swagger UI는 `/docs`에서 확인할 수 있습니다.

### 5️⃣ 프로덕션 실행

```bash
npm run build
npm run start:prod
```

프로덕션 환경 변수를 설정한 상태에서 실행합니다. PM2가 설치된 환경에서는 `pm2 start ecosystem.config.cjs --env production`으로 클러스터 모드를 사용할 수 있습니다.

## 📍 Back-End GitHub 협업

### ▷ Branch 전략

| 브랜치 | 용도 | 예시 |
| :--- | :--- | :--- |
| `main` | 배포 브랜치 | `main` |
| `develop` | 개발 통합 브랜치 | `develop` |
| `{type}/{작업명}` | `develop`에서 분기하는 작업 브랜치 | `feat/auth-domain` |

### ▷ 이슈 유형

| 유형 | 용도 |
| :--- | :--- |
| Feat | 새로운 기능 추가 |
| Fix | 오류 수정 |
| Refactor | 내부 구조 개선 |

### ▷ push 방식

1. 이슈 템플릿으로 작업을 등록하고 담당자를 지정합니다.
2. `develop`에서 작업 브랜치를 만듭니다.
3. 작업을 커밋하고 원격 브랜치에 push합니다.
4. `develop`을 대상으로 PR을 열고 본문에 `Closes #이슈번호`를 넣습니다.
5. 리뷰어 승인 후 작업 PR은 Squash and merge로, `develop`에서 `main`으로 올리는 릴리스 PR은 Create a merge commit으로 머지합니다.

[브랜치·커밋·PR 규칙](docs/GITHUB_CONVENTION.md)

## ⚙️ API 설계

### ▷성공/에러 시 공통으로 쓰는 JSON

일반 JSON 응답은 성공 시 `ResponseInterceptor`, 실패 시 `GlobalExceptionFilter`에서 공통 형식으로 구성합니다. 응답의 날짜 값은 `KstInterceptor`가 KST 문자열로 변환합니다.

**성공 응답**

```json
{
  "resultType": "SUCCESS",
  "message": "과제 조회 성공",
  "data": { "id": 1 }
}
```

**실패 응답**

```json
{
  "resultType": "FAIL",
  "code": 404,
  "errorCode": "NOT_FOUND",
  "reason": "리소스를 찾을 수 없습니다",
  "detail_error": "지정한 리소스를 찾을 수 없음",
  "data": null
}
```

### ▷커스텀 에러 코드

#### **상속 구조**

| Base Class | 설명 |
| :--- | :--- |
| `CustomError` | 도메인 예외의 기본 클래스. `statusCode`, `errorCode`, `reason`, `data`를 포함합니다. |

#### **에러 타입 정리**

| HTTP 상태 | 기본 에러 코드 | 기본 메시지 |
| :---: | :--- | :--- |
| 400 | `BAD_REQUEST` | 잘못된 요청입니다 |
| 401 | `UNAUTHORIZED` | 인증에 실패했습니다 |
| 403 | `FORBIDDEN` | 접근 권한이 없습니다 |
| 404 | `NOT_FOUND` | 리소스를 찾을 수 없습니다 |
| 500 | `INTERNAL_SERVER_ERROR` | 서버 내부 오류가 발생했습니다 |

[응답 및 에러 코드 상세](docs/CODE_CONVENTION.md)

## 📝 주요 API 목록

경로 앞에 공통 접두사 `/api/v1`이 붙습니다. 전체 API 명세는 서버의 Swagger UI(`/docs`)에서 확인할 수 있습니다.

### 🔐 OAuth Domain

| 기능 | Method | Endpoint |
| :--- | :---: | :--- |
| 이메일 회원가입 | POST | `/auth/signup` |
| 웹 로그인 | POST | `/auth/signin` |
| 카카오 웹 로그인 시작 | GET | `/auth/kakao` |
| Apple 웹 로그인 시작 | GET | `/auth/apple` |
| 카카오 앱 로그인 | POST | `/auth/app/signin/kakao` |
| Apple 앱 로그인 | POST | `/auth/app/signin/apple` |
| 웹 토큰 재발급 | POST | `/auth/refresh` |
| 앱 토큰 재발급 | POST | `/auth/app/refresh` |

### 📋 Task Domain

| 기능 | Method | Endpoint |
| :--- | :---: | :--- |
| 과제 생성 | POST | `/task` |
| 과제 목록 조회 | GET | `/task` |
| 과제 상세 조회 | GET | `/task/{taskId}` |
| 과제 수정 | PATCH | `/task/{taskId}` |
| 과제 삭제 | DELETE | `/task/{taskId}` |
| 세부 과제 상태 변경 | PATCH | `/task/subtask/{subTaskId}/status` |
| 팀원 초대 링크 생성 | POST | `/task/{taskId}/invitation` |

### 🔔 Alarm Domain

| 기능 | Method | Endpoint |
| :--- | :---: | :--- |
| 알림 목록 조회 | GET | `/alarm` |
| 읽지 않은 알림 수 조회 | GET | `/alarm/unread-count` |
| 알림 읽음 처리 | PATCH | `/alarm/{alarmId}` |
| 알림 전체 삭제 | DELETE | `/alarm` |
| 과제 알림 설정 변경 | PATCH | `/alarm/settings/task` |
| 푸시 디바이스 등록 | POST | `/alarm/device` |

### 👤 User Domain

| 기능 | Method | Endpoint |
| :--- | :---: | :--- |
| 내 정보 조회 | GET | `/user/me` |
| 프로필 수정 | PATCH | `/user/profile` |
| 프로필 이미지 업로드 URL 발급 | POST | `/user/profile/image-upload-url` |
| 폴더 생성 | POST | `/user/folder` |
| 폴더 상세 조회 | GET | `/user/folder/{folderId}` |

### 📂 Reference Domain

| 기능 | Method | Endpoint |
| :--- | :---: | :--- |
| 과제 자료 업로드 URL 발급 | POST | `/reference/data/{taskId}/upload-url` |
| 과제 자료 등록 | POST | `/reference/data/{taskId}` |
| 커뮤니케이션 생성 | POST | `/reference/communication/{taskId}` |
| 회의록 생성 | POST | `/reference/log/{taskId}` |
