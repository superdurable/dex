/*
 * Legacy Materials in this file remain under their original licenses.
 * See LEGACY_NOTICES.md.
 */

/*
 * Modifications Copyright (c) 2026 Super Durable, Inc.
 *
 * Modifications after the Legacy Cutoff are licensed under the
 * Sustainable Use License 1.0.
 * Legacy Materials remain under their original licenses.
 * See LICENSE and LEGACY_NOTICES.md.
 */

package io.superdurable.dex;

import io.superdurable.dex.exceptions.FlowDefinitionException;
import io.superdurable.gen.IndexType;

import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.lang.reflect.ParameterizedType;
import java.lang.reflect.Type;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Validates and indexes the Flow definitions shared by a client or worker.
 *
 * <p>Construct a registry once after assembling all application Flow instances. Construction fails
 * early for duplicate Flow types, Step types, RPC names, or persistence definition names; invalid
 * start-Step typing; missing definitions; unsupported RPC signatures; unregistered locks or
 * transition targets; and final RPC classes or methods. RPC classes must be non-final so the client
 * can create strongly typed stubs; Kotlin users must mark those classes and methods {@code open}.
 *
 * <pre>{@code
 * Registry registry = new Registry(Arrays.<Flow<?>>asList(
 *         new OrderFlow(),
 *         new BillingFlow()));
 * }</pre>
 */
public final class Registry {
    private final List<Flow<?>> flows;
    private final Map<String, RegisteredFlow> registeredFlows;
    private final Map<String, IndexType> attributeIndexes;
    private final Map<Stream<?>, RegisteredFlow> streamFlows;

    /**
     * Builds and validates a registry from application Flow instances.
     *
     * @param flows the nonnull Flow instances available to clients and workers
     * @throws IllegalArgumentException if the list or any Flow definition violates the registry
     *     contract
     */
    public Registry(final List<Flow<?>> flows) {
        if (flows == null) {
            throw new FlowDefinitionException("Flow definitions are required");
        }
        final Map<String, IndexType> indexes = new LinkedHashMap<String, IndexType>();
        final Map<String, RegisteredFlow> assembled = assemble(flows, indexes);
        this.flows = Collections.unmodifiableList(new ArrayList<Flow<?>>(flows));
        this.registeredFlows = Collections.unmodifiableMap(assembled);
        this.attributeIndexes = Collections.unmodifiableMap(indexes);
        final Map<Stream<?>, RegisteredFlow> owners =
                new IdentityHashMap<Stream<?>, RegisteredFlow>();
        for (RegisteredFlow registered : assembled.values()) {
            for (PersistenceDefinition definition : registered.getPersistence().values()) {
                if (definition instanceof Stream) {
                    final Stream<?> stream = (Stream<?>) definition;
                    if (owners.put(stream, registered) != null) {
                        throw new FlowDefinitionException(
                                "Stream " + stream.getStreamName()
                                        + " is registered by multiple Flows");
                    }
                }
            }
        }
        this.streamFlows = Collections.unmodifiableMap(owners);
    }

    List<Flow<?>> getFlows() {
        return flows;
    }

    Set<String> getFlowTypes() {
        return registeredFlows.keySet();
    }

    Map<String, IndexType> getAttributeIndexes() {
        return attributeIndexes;
    }

    RegisteredFlow getFlow(final String flowType) {
        final RegisteredFlow flow = registeredFlows.get(flowType);
        if (flow == null) {
            throw new FlowDefinitionException("Flow is not registered: " + flowType);
        }
        return flow;
    }

    RegisteredFlow getFlow(final Class<?> flowClass) {
        for (RegisteredFlow flow : registeredFlows.values()) {
            if (flow.getFlow().getClass() == flowClass) {
                return flow;
            }
        }
        throw new FlowDefinitionException(
                "Flow class is not registered: " + flowClass.getName());
    }

    RegisteredFlow getFlow(final Stream<?> stream) {
        final RegisteredFlow flow = streamFlows.get(stream);
        if (flow == null) {
            throw new FlowDefinitionException(
                    "Stream is not registered: " + stream.getStreamName());
        }
        return flow;
    }

    // A same-named Channel or Stream is not a mismatch; only Attribute and AttributeMap are.
    void requireRegisteredAttribute(final PersistenceDefinition definition) {
        String mismatchedFlowType = null;
        for (RegisteredFlow flow : registeredFlows.values()) {
            final PersistenceDefinition registered = flow.getPersistence().get(definition.getName());
            if (registered == definition) {
                return;
            }
            if (mismatchedFlowType == null
                    && (registered instanceof Attribute || registered instanceof AttributeMap)) {
                mismatchedFlowType = flow.getName();
            }
        }
        final String kind = definition instanceof AttributeMap ? "AttributeMap " : "Attribute ";
        if (mismatchedFlowType != null) {
            throw new FlowDefinitionException(
                    kind + definition.getName()
                            + " differs from the definition registered by Flow "
                            + mismatchedFlowType
                            + "; pass the same definition object that the Flow registers");
        }
        throw new FlowDefinitionException(
                kind + definition.getName() + " is not registered by any Flow in the Registry");
    }

    private static Map<String, RegisteredFlow> assemble(
            final List<Flow<?>> flows,
            final Map<String, IndexType> attributeIndexes) {
        final Map<String, RegisteredFlow> assembled =
                new LinkedHashMap<String, RegisteredFlow>();
        for (Flow<?> flow : flows) {
            if (flow == null) {
                throw new FlowDefinitionException("Flow definition is null");
            }
            final String flowType = requireDefinitionName("Flow type", flow.getFlowType());
            if (assembled.containsKey(flowType)) {
                throw new FlowDefinitionException("Duplicate Flow: " + flowType);
            }
            assembled.put(flowType, assembleFlow(flowType, flow, attributeIndexes));
        }
        return assembled;
    }

    private static RegisteredFlow assembleFlow(
            final String flowType,
            final Flow<?> flow,
            final Map<String, IndexType> attributeIndexes) {
        final StepList<?> definitions = flow.getSteps();
        if (definitions == null) {
            throw new FlowDefinitionException("Flow " + flowType + " requires Steps");
        }
        final Map<String, RegisteredStep> steps =
                new LinkedHashMap<String, RegisteredStep>();
        final Map<Class<?>, RegisteredStep> stepsByClass =
                new LinkedHashMap<Class<?>, RegisteredStep>();
        RegisteredStep startStep = null;
        for (StepDef definition : definitions.getDefinitions()) {
            if (definition == null || definition.getStep() == null) {
                throw new FlowDefinitionException("Flow " + flowType + " has a null Step");
            }
            final Step<?> step = definition.getStep();
            final String stepType = requireDefinitionName(
                    "Flow " + flowType + " Step type",
                    step.getStepType());
            if (step.getInputType() == null) {
                throw new FlowDefinitionException(
                        "Flow " + flowType + " Step " + stepType + " requires an input type");
            }
            if (steps.containsKey(stepType)) {
                throw new FlowDefinitionException(
                        "Flow " + flowType + " has duplicate Step " + stepType);
            }
            if (stepsByClass.containsKey(step.getClass())) {
                throw new FlowDefinitionException(
                        "Flow " + flowType + " has duplicate Step class "
                                + step.getClass().getName());
            }
            final RegisteredStep registered =
                    new RegisteredStep(stepType, step, definition.isStartStep());
            steps.put(stepType, registered);
            stepsByClass.put(step.getClass(), registered);
            if (definition.isStartStep()) {
                if (startStep != null) {
                    throw new FlowDefinitionException(
                            "Flow " + flowType + " must not have multiple start Steps");
                }
                startStep = registered;
            }
        }
        if (startStep != null) {
            validateStartInputType(flow, startStep.getStep().getInputType());
        }

        final PersistenceSchema schema = flow.getPersistenceSchema();
        if (schema == null) {
            throw new FlowDefinitionException(
                    "Flow " + flowType + " requires a persistence schema");
        }
        final Map<String, PersistenceDefinition> persistence =
                assemblePersistence(flowType, schema, attributeIndexes);
        final boolean hasLockRequirements =
                validateRequiredLockAttributes(flowType, persistence);
        if (hasLockRequirements) {
            // The check and every default request must use one read of each Step's options.
            for (Map.Entry<String, RegisteredStep> entry : steps.entrySet()) {
                final RegisteredStep captured = entry.getValue().withCapturedOptions();
                entry.setValue(captured);
                stepsByClass.put(captured.getStep().getClass(), captured);
                if (captured.isStarting()) {
                    startStep = captured;
                }
            }
        }
        final Map<String, RegisteredRpc> rpcs = assembleRpcs(flowType, flow, persistence);
        return new RegisteredFlow(
                flowType,
                flow,
                overridesTimeoutHandler(flow),
                steps,
                stepsByClass,
                startStep,
                rpcs,
                persistence,
                hasLockRequirements);
    }

    private static boolean overridesTimeoutHandler(final Flow<?> flow) {
        try {
            return flow.getClass()
                    .getMethod("handleTimeout", Context.class)
                    .getDeclaringClass() != Flow.class;
        } catch (NoSuchMethodException exception) {
            throw new FlowDefinitionException(
                    "Flow " + flow.getFlowType() + " timeout handler cannot be inspected",
                    exception);
        }
    }

    private static Map<String, PersistenceDefinition> assemblePersistence(
            final String flowType,
            final PersistenceSchema schema,
            final Map<String, IndexType> attributeIndexes) {
        final Map<String, PersistenceDefinition> persistence =
                new LinkedHashMap<String, PersistenceDefinition>();
        for (PersistenceDefinition definition : schema.getAttributes()) {
            addPersistence(flowType, persistence, definition, attributeIndexes);
        }
        for (PersistenceDefinition definition : schema.getChannels()) {
            addPersistence(flowType, persistence, definition, attributeIndexes);
        }
        for (PersistenceDefinition definition : schema.getStreams()) {
            addPersistence(flowType, persistence, definition, attributeIndexes);
        }
        return persistence;
    }

    /**
     * Checks that every declared coordination lock names a singleton Attribute of the same Flow.
     *
     * @return {@code true} when any definition of the Flow declares a lock requirement
     */
    private static boolean validateRequiredLockAttributes(
            final String flowType,
            final Map<String, PersistenceDefinition> persistence) {
        boolean hasLockRequirements = false;
        for (PersistenceDefinition definition : persistence.values()) {
            final LockRequirement requirement = definition.getLockRequirement();
            hasLockRequirements |= requirement != null;
            if (requirement == null || requirement.getMode() != LockRequirement.Mode.ATTRIBUTE) {
                continue;
            }
            final boolean isChannel =
                    definition instanceof Channel || definition instanceof ChannelMap;
            final String usage = definition.getClass().getSimpleName() + " "
                    + definition.getName() + (isChannel ? " publish lock" : " write lock");
            final String lockName = requirement.getLockAttributeName();
            final PersistenceDefinition lockDefinition = persistence.get(lockName);
            if (lockDefinition instanceof AttributeMap) {
                throw new FlowDefinitionException(
                        "Flow " + flowType + " " + usage + ": lock Attribute " + lockName
                                + " is an AttributeMap; use a singleton Attribute");
            }
            if (!(lockDefinition instanceof Attribute)) {
                throw new FlowDefinitionException(
                        "Flow " + flowType + " " + usage + ": lock Attribute " + lockName
                                + " is not in the PersistenceSchema");
            }
        }
        return hasLockRequirements;
    }

    private static void addPersistence(
            final String flowType,
            final Map<String, PersistenceDefinition> persistence,
            final PersistenceDefinition definition,
            final Map<String, IndexType> attributeIndexes) {
        if (definition == null) {
            throw new FlowDefinitionException(
                    "Flow " + flowType + " has a null persistence definition");
        }
        if (persistence.put(definition.getName(), definition) != null) {
            throw new FlowDefinitionException(
                    "Flow " + flowType + " has duplicate persistence definition "
                            + definition.getName());
        }
        registerAttributeIndex(flowType, definition, attributeIndexes);
    }

    private static void registerAttributeIndex(
            final String flowType,
            final PersistenceDefinition definition,
            final Map<String, IndexType> attributeIndexes) {
        final AttributeIndex index;
        final boolean attributeMap;
        if (definition instanceof Attribute) {
            index = ((Attribute<?>) definition).getIndex();
            attributeMap = false;
        } else if (definition instanceof AttributeMap) {
            index = ((AttributeMap<?>) definition).getIndex();
            attributeMap = true;
        } else {
            return;
        }
        if (index == null) {
            return;
        }
        final String configuredKey = index.getIndexKey();
        if (attributeMap && (configuredKey == null || configuredKey.trim().isEmpty())) {
            throw new FlowDefinitionException(
                    "Flow " + flowType + " indexed AttributeMap " + definition.getName()
                            + " requires an index key");
        }
        final String key = configuredKey == null || configuredKey.isEmpty()
                ? definition.getName()
                : configuredKey;
        final IndexType type = mapIndexType(index.getType());
        final IndexType existing = attributeIndexes.put(key, type);
        if (existing != null && existing != type) {
            throw new FlowDefinitionException(
                    "Attribute index " + key + " has conflicting types " + existing
                            + " and " + type);
        }
    }

    private static IndexType mapIndexType(final AttributeIndex.Type type) {
        switch (type) {
            case KEYWORD:
                return IndexType.INDEX_TYPE_KEYWORD;
            case FULL_TEXT:
                return IndexType.INDEX_TYPE_TEXT;
            case KEYWORD_ARRAY:
                return IndexType.INDEX_TYPE_KEYWORD_ARRAY;
            case INT:
                return IndexType.INDEX_TYPE_INT;
            case DOUBLE:
                return IndexType.INDEX_TYPE_DOUBLE;
            case BOOL:
                return IndexType.INDEX_TYPE_BOOL;
            case DATETIME:
                return IndexType.INDEX_TYPE_DATETIME;
            default:
                throw new FlowDefinitionException("Unsupported Attribute index type: " + type);
        }
    }

    private static Map<String, RegisteredRpc> assembleRpcs(
            final String flowType,
            final Flow<?> flow,
            final Map<String, PersistenceDefinition> persistence) {
        final Map<String, RegisteredRpc> rpcs = new LinkedHashMap<String, RegisteredRpc>();
        for (Method method : flow.getClass().getMethods()) {
            final RPC annotation = method.getAnnotation(RPC.class);
            if (annotation == null) {
                continue;
            }
            validateRpcInterceptability(flow.getClass(), method);
            if (annotation.lockWaitMillis() < -1 || annotation.lockWaitMillis() > 0xffffffffL) {
                throw new FlowDefinitionException("RPC lockWaitMillis must be -1 or 0 to 4294967295");
            }
            if (annotation.timeoutSeconds() < 0) {
                throw new FlowDefinitionException(
                        "Flow " + flowType + " RPC " + method.getName()
                                + " timeout must not be negative");
            }
            final String name = requireDefinitionName(
                    "Flow " + flowType + " RPC name",
                    annotation.name().isEmpty() ? method.getName() : annotation.name());
            validateRpcSignature(flowType, method);
            final List<String> locks = validateRpcLocks(
                    flowType,
                    name,
                    annotation,
                    persistence);
            final RpcStateLoads stateLoads = validateRpcStateLoads(
                    flowType, name, annotation, persistence);
            method.setAccessible(true);
            final RegisteredRpc rpc = new RegisteredRpc(
                    name, method, annotation, locks, stateLoads);
            if (rpcs.put(name, rpc) != null) {
                throw new FlowDefinitionException(
                        "Flow " + flowType + " has duplicate RPC " + name);
            }
        }
        return rpcs;
    }

    private static void validateRpcInterceptability(
            final Class<?> flowClass,
            final Method method) {
        if (Modifier.isFinal(flowClass.getModifiers())) {
            throw new FlowDefinitionException(
                    "RPC Flow class must not be final because RPC stubs subclass it. "
                            + "In Kotlin, classes are final by default; declare the Flow class "
                            + "with 'open': " + flowClass.getName());
        }
        if (Modifier.isFinal(method.getModifiers())) {
            throw new FlowDefinitionException(
                    "RPC method must not be final because RPC stubs override it. "
                            + "In Kotlin, methods are final by default; declare the RPC method "
                            + "with 'open': " + flowClass.getName() + "." + method.getName());
        }
    }

    private static List<String> validateRpcLocks(
            final String flowType,
            final String rpcName,
            final RPC annotation,
            final Map<String, PersistenceDefinition> persistence) {
        final List<String> locks = new ArrayList<String>();
        final Set<String> seen = new HashSet<String>();
        for (String name : annotation.lockAttributes()) {
            final PersistenceDefinition definition = persistence.get(name);
            if (!(definition instanceof Attribute)) {
                throw new FlowDefinitionException(
                        "Flow " + flowType + " RPC " + rpcName
                                + " lock Attribute is not registered: " + name);
            }
            addLock(flowType, rpcName, locks, seen, name);
        }
        for (RPCAttributeMapLock lock : annotation.lockAttributeMaps()) {
            final PersistenceDefinition definition = persistence.get(lock.attribute());
            if (!(definition instanceof AttributeMap)) {
                throw new FlowDefinitionException(
                        "Flow " + flowType + " RPC " + rpcName
                                + " lock AttributeMap is not registered: " + lock.attribute());
            }
            addLock(
                    flowType,
                    rpcName,
                    locks,
                    seen,
                    physicalName(lock.attribute(), lock.instance()));
        }
        return Collections.unmodifiableList(locks);
    }

    private static void addLock(
            final String flowType,
            final String rpcName,
            final List<String> locks,
            final Set<String> seen,
            final String lock) {
        if (!seen.add(lock)) {
            throw new FlowDefinitionException(
                    "Flow " + flowType + " RPC " + rpcName
                            + " has duplicate Attribute lock " + lock);
        }
        locks.add(lock);
    }

    private static RpcStateLoads validateRpcStateLoads(
            final String flowType,
            final String rpcName,
            final RPC annotation,
            final Map<String, PersistenceDefinition> persistence) {
        final List<String> attributeMaps = validateRpcMapLoads(
                flowType, rpcName, "AttributeMap", annotation.loadAttributeMaps(),
                annotation.loadAttributeMapInstances(), persistence, AttributeMap.class);
        final List<String> channels = validateRpcDefinitionLoads(
                flowType, rpcName, "Channel", annotation.loadChannels(),
                persistence, Channel.class);
        final List<String> channelMaps = validateRpcMapLoads(
                flowType, rpcName, "ChannelMap", annotation.loadChannelMaps(),
                annotation.loadChannelMapInstances(), persistence, ChannelMap.class);
        return new RpcStateLoads(attributeMaps, channels, channelMaps);
    }

    private static List<String> validateRpcDefinitionLoads(
            final String flowType,
            final String rpcName,
            final String kind,
            final String[] names,
            final Map<String, PersistenceDefinition> persistence,
            final Class<?> expectedType) {
        final Set<String> seen = new HashSet<String>();
        final List<String> loads = new ArrayList<String>();
        for (String name : names) {
            if (!expectedType.isInstance(persistence.get(name))) {
                throw new FlowDefinitionException(
                        "Flow " + flowType + " RPC " + rpcName + " loads an unregistered "
                                + kind + ": " + name);
            }
            if (!seen.add(name)) {
                throw new FlowDefinitionException(
                        "Flow " + flowType + " RPC " + rpcName + " has duplicate "
                                + kind + " load " + name);
            }
            loads.add(name);
        }
        Collections.sort(loads);
        return Collections.unmodifiableList(loads);
    }

    private static List<String> validateRpcMapLoads(
            final String flowType,
            final String rpcName,
            final String kind,
            final String[] names,
            final String[] instances,
            final Map<String, PersistenceDefinition> persistence,
            final Class<?> expectedType) {
        final Set<String> seen = new HashSet<String>();
        final List<String> physicalNames = new ArrayList<String>();
        for (String name : names) {
            if (!expectedType.isInstance(persistence.get(name))) {
                throw new FlowDefinitionException(
                        "Flow " + flowType + " RPC " + rpcName + " loads an unregistered "
                                + kind + ": " + name);
            }
            addRpcMapLoad(
                    flowType, rpcName, kind, name, name + "/", seen, physicalNames);
        }
        for (String instanceName : instances) {
            final int separator = instanceName.indexOf('/');
            final String name = separator < 0 ? instanceName : instanceName.substring(0, separator);
            if (separator < 0 || separator == instanceName.length() - 1
                    || !expectedType.isInstance(persistence.get(name))) {
                throw new FlowDefinitionException(
                        "Flow " + flowType + " RPC " + rpcName + " loads an unregistered "
                                + kind + ": " + instanceName);
            }
            final String instance = instanceName.substring(separator + 1);
            if (instance.indexOf('/') >= 0) {
                throw new FlowDefinitionException(
                        "Flow " + flowType + " RPC " + rpcName
                                + " map instance must not contain /");
            }
            addRpcMapLoad(
                    flowType, rpcName, kind, instanceName, physicalName(name, instance), seen,
                    physicalNames);
        }
        Collections.sort(physicalNames);
        return Collections.unmodifiableList(physicalNames);
    }

    private static void addRpcMapLoad(
            final String flowType,
            final String rpcName,
            final String kind,
            final String source,
            final String physicalName,
            final Set<String> seen,
            final List<String> physicalNames) {
        if (!seen.add(physicalName)) {
            throw new FlowDefinitionException(
                    "Flow " + flowType + " RPC " + rpcName + " has duplicate "
                            + kind + " load " + source);
        }
        physicalNames.add(physicalName);
    }

    private static void validateRpcSignature(
            final String flowType,
            final Method method) {
        final String prefix = "Flow " + flowType + " RPC " + method.getName();
        final Class<?>[] parameters = method.getParameterTypes();
        if (parameters.length < 1 || parameters.length > 2 || parameters[0] != Context.class) {
            throw new FlowDefinitionException(
                    prefix + " must accept Context and optional typed input");
        }
        if (method.getReturnType() != RPCResult.class && method.getReturnType() != Void.TYPE) {
            throw new FlowDefinitionException(prefix + " must return RPCResult<O> or void");
        }
        if (method.getReturnType() == RPCResult.class
                && !(method.getGenericReturnType() instanceof ParameterizedType)) {
            throw new FlowDefinitionException(prefix + " must declare its RPCResult output type");
        }
    }

    private static void validateStartInputType(
            final Flow<?> flow,
            final Class<?> registeredType) {
        final Class<?> inputType = findFlowInputType(flow.getClass());
        if (inputType == null) {
            throw new FlowDefinitionException(
                    "Flow must declare a concrete start input type: "
                            + flow.getClass().getName());
        }
        if (!inputType.isAssignableFrom(registeredType)) {
            throw new FlowDefinitionException(
                    "Flow input type " + inputType.getName()
                            + " is not assignable from start Step input type "
                            + registeredType.getName());
        }
    }

    private static Class<?> findFlowInputType(final Class<?> flowClass) {
        for (Type interfaceType : flowClass.getGenericInterfaces()) {
            final Class<?> inputType = findFlowInputType(interfaceType);
            if (inputType != null) {
                return inputType;
            }
        }
        final Type superclass = flowClass.getGenericSuperclass();
        return superclass == null ? null : findFlowInputType(superclass);
    }

    private static Class<?> findFlowInputType(final Type candidate) {
        if (candidate instanceof ParameterizedType) {
            final ParameterizedType parameterized = (ParameterizedType) candidate;
            if (parameterized.getRawType() == Flow.class) {
                final Type input = parameterized.getActualTypeArguments()[0];
                if (input instanceof Class) {
                    return (Class<?>) input;
                }
                throw new FlowDefinitionException(
                        "Flow start input must be a concrete Class: " + input.getTypeName());
            }
            if (parameterized.getRawType() instanceof Class) {
                return findFlowInputType((Class<?>) parameterized.getRawType());
            }
        }
        if (candidate instanceof Class && candidate != Object.class) {
            return findFlowInputType((Class<?>) candidate);
        }
        return null;
    }

    static String physicalName(final String name, final String instance) {
        final String value = Attribute.requireMapInstance(instance);
        try {
            return name + "/" + java.net.URLEncoder.encode(value, "UTF-8").replace("+", "%20");
        } catch (java.io.UnsupportedEncodingException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    static boolean skipsWaitFor(final Step<?> step) {
        try {
            return step.getClass()
                    .getMethod("waitFor", Context.class, Object.class)
                    .getDeclaringClass() == Step.class;
        } catch (NoSuchMethodException exception) {
            throw new FlowDefinitionException(
                    "Step " + step.getStepType() + " waitFor signature is invalid",
                    exception);
        }
    }

    private static String requireDefinitionName(final String description, final String name) {
        try {
            return Attribute.requireName(name);
        } catch (IllegalArgumentException failure) {
            throw new FlowDefinitionException(description + " is invalid", failure);
        }
    }

    static final class RegisteredFlow {
        private final String name;
        private final Flow<?> flow;
        private final boolean hasTimeoutHandler;
        private final Map<String, RegisteredStep> steps;
        private final Map<Class<?>, RegisteredStep> stepsByClass;
        private final RegisteredStep startStep;
        private final Map<String, RegisteredRpc> rpcs;
        private final Map<String, PersistenceDefinition> persistence;
        private final boolean hasLockRequirements;

        RegisteredFlow(
                final String name,
                final Flow<?> flow,
                final boolean hasTimeoutHandler,
                final Map<String, RegisteredStep> steps,
                final Map<Class<?>, RegisteredStep> stepsByClass,
                final RegisteredStep startStep,
                final Map<String, RegisteredRpc> rpcs,
                final Map<String, PersistenceDefinition> persistence,
                final boolean hasLockRequirements) {
            this.hasLockRequirements = hasLockRequirements;
            this.name = name;
            this.flow = flow;
            this.hasTimeoutHandler = hasTimeoutHandler;
            this.steps = Collections.unmodifiableMap(steps);
            this.stepsByClass = Collections.unmodifiableMap(stepsByClass);
            this.startStep = startStep;
            this.rpcs = Collections.unmodifiableMap(rpcs);
            this.persistence = Collections.unmodifiableMap(persistence);
        }

        String getName() { return name; }
        Flow<?> getFlow() { return flow; }
        boolean hasTimeoutHandler() { return hasTimeoutHandler; }
        Map<String, RegisteredStep> getSteps() { return steps; }
        RegisteredStep getStep(final Class<?> stepClass) {
            if (stepClass == null) {
                throw new FlowDefinitionException(
                        "Flow " + name + " Step class is required");
            }
            final RegisteredStep step = stepsByClass.get(stepClass);
            if (step == null) {
                throw new FlowDefinitionException(
                        "Flow " + name + " Step class is not registered: "
                                + stepClass.getName());
            }
            return step;
        }
        RegisteredStep getStartStep() { return startStep; }
        Map<String, RegisteredRpc> getRpcs() { return rpcs; }
        Map<String, PersistenceDefinition> getPersistence() { return persistence; }
        /** Reports whether any definition declares a write or publish lock requirement. */
        boolean hasLockRequirements() { return hasLockRequirements; }

        RegisteredStep getStep(final String name) {
            final RegisteredStep step = steps.get(name);
            if (step == null) {
                throw new FlowDefinitionException(
                        "Flow " + this.name + " Step is not registered: " + name);
            }
            return step;
        }

        RegisteredRpc getRpc(final String name) {
            final RegisteredRpc rpc = rpcs.get(name);
            if (rpc == null) {
                throw new FlowDefinitionException(
                        "Flow " + this.name + " RPC is not registered: " + name);
            }
            return rpc;
        }

        RegisteredRpc getRpcByMethod(final String methodName) {
            for (RegisteredRpc rpc : rpcs.values()) {
                if (rpc.getMethod().getName().equals(methodName)) {
                    return rpc;
                }
            }
            throw new FlowDefinitionException(
                    "Flow " + name + " RPC method is not registered: " + methodName);
        }
    }

    static final class RegisteredStep {
        private final String name;
        private final Step<?> step;
        private final boolean starting;
        private final boolean skipWaitFor;
        private final boolean optionsCaptured;
        private final StepOptions capturedOptions;
        private final Set<String> waitForLockKeys;
        private final Set<String> executeLockKeys;

        RegisteredStep(final String name, final Step<?> step, final boolean starting) {
            this(name, step, starting, Registry.skipsWaitFor(step), false, null);
        }

        private RegisteredStep(
                final String name,
                final Step<?> step,
                final boolean starting,
                final boolean skipWaitFor,
                final boolean optionsCaptured,
                final StepOptions capturedOptions) {
            this.name = name;
            this.step = step;
            this.starting = starting;
            this.skipWaitFor = skipWaitFor;
            this.optionsCaptured = optionsCaptured;
            this.capturedOptions = capturedOptions;
            this.waitForLockKeys = capturedOptions == null
                    ? Collections.<String>emptySet()
                    : lockKeys(capturedOptions.getWaitForLocks());
            this.executeLockKeys = capturedOptions == null
                    ? Collections.<String>emptySet()
                    : lockKeys(capturedOptions.getExecuteLocks());
        }

        /** Returns this Step with its options read once, for a Flow with lock requirements. */
        RegisteredStep withCapturedOptions() {
            return new RegisteredStep(
                    name, step, starting, skipWaitFor, true, step.getStepOptions());
        }

        String getName() { return name; }
        Step<?> getStep() { return step; }
        boolean isStarting() { return starting; }
        boolean skipsWaitFor() { return skipWaitFor; }

        /**
         * Returns the options a request uses when no movement overrides them: the captured value
         * in a Flow with lock requirements, otherwise a fresh {@link Step#getStepOptions()} call.
         */
        StepOptions getDefaultStepOptions() {
            return optionsCaptured ? capturedOptions : step.getStepOptions();
        }

        /** Returns the captured waitFor lock keys; empty when options were not captured. */
        Set<String> getWaitForLockKeys() { return waitForLockKeys; }

        /** Returns the captured execute lock keys; empty when options were not captured. */
        Set<String> getExecuteLockKeys() { return executeLockKeys; }

        private static Set<String> lockKeys(final List<AttributeLock> locks) {
            final Set<String> keys = new HashSet<String>();
            for (AttributeLock lock : locks) {
                if (lock != null) {
                    keys.add(lock.getInstance() == null
                            ? lock.getAttribute()
                            : physicalName(lock.getAttribute(), lock.getInstance()));
                }
            }
            return Collections.unmodifiableSet(keys);
        }
    }

    static final class RegisteredRpc {
        private final String name;
        private final Method method;
        private final RPC annotation;
        private final List<String> locks;
        private final Set<String> lockKeys;
        private final RpcStateLoads stateLoads;

        RegisteredRpc(
                final String name,
                final Method method,
                final RPC annotation,
                final List<String> locks,
                final RpcStateLoads stateLoads) {
            this.name = name;
            this.method = method;
            this.annotation = annotation;
            this.locks = locks;
            this.lockKeys = Collections.unmodifiableSet(new HashSet<String>(locks));
            this.stateLoads = stateLoads;
        }

        String getName() { return name; }
        Method getMethod() { return method; }
        RPC getAnnotation() { return annotation; }
        List<String> getLocks() { return locks; }
        Set<String> getLockKeys() { return lockKeys; }
        RpcStateLoads getStateLoads() { return stateLoads; }
    }

    static final class RpcStateLoads {
        private final List<String> attributeMaps;
        private final List<String> channels;
        private final List<String> channelMaps;

        RpcStateLoads(
                final List<String> attributeMaps,
                final List<String> channels,
                final List<String> channelMaps) {
            this.attributeMaps = attributeMaps;
            this.channels = channels;
            this.channelMaps = channelMaps;
        }

        List<String> getAttributeMaps() { return attributeMaps; }
        List<String> getChannels() { return channels; }
        List<String> getChannelMaps() { return channelMaps; }
    }
}
