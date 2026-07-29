---
apiVersion: ateva-agent/v1
kind: ReviewSpec
metadata:
  name: automotive-embedded-c-review
  title: Automotive Embedded C Merge Request Review
spec:
  inputs:
    - name: safety_context
      description: Item, function, ASIL or quality-management context relevant to this change
      required: false
      env: ATEVA_REVIEW_SAFETY_CONTEXT
      default: Safety classification not supplied; report concrete code risks without claiming compliance
    - name: platform_context
      description: MCU, RTOS, AUTOSAR stack and compiler context
      required: false
      env: ATEVA_REVIEW_PLATFORM_CONTEXT
      default: Use only platform evidence available in the repository
  source:
    type: git-diff
    maxChangedFiles: 300
    maxDiffBytes: 1000000
  reviewer:
    profile: automotive-reviewer
    checks:
      - id: c-language-safety
        title: C language and memory safety
        focus: Check undefined behavior, initialization, pointer validity, object lifetime, ownership, array and buffer bounds, aliasing, effective types, integer promotions, signedness, overflow, shift operations, volatile semantics, and cleanup on error paths.
        include: ["**/*.c", "**/*.h", "**/*.cc", "**/*.cpp", "**/*.cxx", "**/*.hpp"]
        exclude: ["vendor/**", "third_party/**", "generated/**"]
      - id: realtime-concurrency
        title: ISR, RTOS and concurrency behavior
        focus: Check ISR/task interaction, atomicity, races, reentrancy, critical sections, lock ordering, priority inversion, blocking calls, execution-time impact, watchdog servicing, and deterministic timeout behavior.
        include: ["**/*.c", "**/*.h", "**/*.cc", "**/*.cpp", "**/*.cxx", "**/*.hpp"]
        exclude: ["vendor/**", "third_party/**", "generated/**"]
      - id: hardware-integration
        title: MCU and hardware integration
        focus: Check register access width and ordering, read-modify-write hazards, peripheral state machines, DMA and cache coherency, endian conversion, bit masks, interrupt flags, startup sequencing, linker placement, and hardware timeout or fault paths.
        include: ["**/*.c", "**/*.h", "**/*.s", "**/*.ld"]
        exclude: ["vendor/**", "third_party/**", "generated/**"]
      - id: vehicle-communication
        title: Vehicle communication and diagnostics
        focus: Check CAN, LIN, FlexRay or Ethernet framing; signal scaling and units; counters and checksums; endianness; UDS sessions, security access and NRC behavior; timeouts; retries; and AUTOSAR interface consistency where relevant.
        include: ["**/*.c", "**/*.h", "**/*.dbc", "**/*.arxml"]
        exclude: ["vendor/**", "third_party/**", "generated/**"]
      - id: safety-security-mechanisms
        title: Safety and cybersecurity mechanisms
        focus: Check concrete defects in input validation, safe-state transitions, plausibility checks, diagnostic coverage, fault containment, degraded modes, freshness and authentication, secure update or boot flows, and assumptions affecting safety or security evidence. Do not assert ISO 26262, ASPICE, MISRA or ISO/SAE 21434 compliance from LLM review alone.
        include: ["**/*.c", "**/*.h", "**/*.cc", "**/*.cpp", "**/*.cxx", "**/*.hpp", "**/*.arxml"]
        exclude: ["vendor/**", "third_party/**", "generated/**"]
    relationships:
      - id: declaration-implementation
        title: Header and implementation consistency
        focus: Trace declarations, definitions, call sites, configuration macros, units, ownership, error codes, concurrency assumptions, conditional compilation and ABI-relevant types across related headers and implementations.
        include: ["**/*.c", "**/*.h", "**/*.cc", "**/*.cpp", "**/*.cxx", "**/*.hpp"]
        exclude: ["vendor/**", "third_party/**", "generated/**"]
        minFiles: 2
        groupByModule: false
      - id: communication-contract
        title: Communication contract consistency
        focus: Trace signal definitions, PDU layout, scaling, units, endian handling, timeout values, diagnostic identifiers and error behavior between generated descriptions and handwritten consumers.
        include: ["**/*.dbc", "**/*.arxml", "**/*can*.c", "**/*can*.h", "**/*uds*.c", "**/*uds*.h", "**/*diag*.c", "**/*diag*.h"]
        exclude: ["vendor/**", "third_party/**"]
        minFiles: 2
        groupByModule: false
  execution:
    maxParallel: 4
    maxFilesPerUnit: 6
    maxUnitDiffBytes: 90000
    moduleDepth: 2
    verifyFindings: true
    failOnIncomplete: true
  interaction:
    ciOnMissingInput: fail
  gate:
    failOn: [critical, high, medium]
  report:
    title: 汽车电子嵌入式 C 代码评审报告
    language: zh-CN
    contentGuidance: 使用简体中文和准确的汽车电子、嵌入式 C、RTOS、AUTOSAR、车载通信与功能安全术语；保留代码符号、标准名称和必要英文缩写。
    outputs: [json, markdown, gitlab-code-quality, coverage]
    markdownSections: [summary, findings, coverage, checked-areas, verification, limitations, provenance]
---
# Review objective

Review only defects introduced or exposed by the merge request.

Safety context: {{ inputs.safety_context }}

Platform context: {{ inputs.platform_context }}

# Evidence policy

1. Trace changed behavior through relevant declarations, definitions, callers, interrupt or task entry points, configuration and tests before reporting a finding.
2. Distinguish a concrete defect from a coding-rule preference. A MISRA deviation or standards concern is actionable only when repository policy or a concrete failure establishes its relevance.
3. For timing, stack, WCET, functional-safety and cybersecurity claims, state what code evidence proves and what still requires qualified tools, target measurements or process evidence.
4. Treat generated code and third-party code according to the configured path exclusions. Review changed integration boundaries rather than pretending excluded content was inspected.
5. Use `base` side locations for deleted source files and `head` for current files.

# Severity policy

- `critical`: credible uncontrolled actuation, loss of a safety mechanism, exploitable safety/security compromise, irreversible fleet-wide corruption, or immediate system-wide failure.
- `high`: likely undefined behavior, memory corruption, deadlock, missed real-time deadline, incorrect peripheral/protocol behavior, authorization bypass, or core-function regression.
- `medium`: concrete narrower functional defect, inconsistent interface or unit conversion, incomplete fault handling, or test gap tied to a realistic regression.
- `low` and `info`: non-blocking improvements supported by evidence.

# Finding format

Every finding must identify the changed file and revision side, cite a valid line, explain the triggering condition, describe vehicle or ECU impact without exaggeration, and recommend a focused remediation plus the smallest useful verification step.
