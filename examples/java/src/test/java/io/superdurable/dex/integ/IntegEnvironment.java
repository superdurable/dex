/*
 * Copyright (c) 2022-2026 Super Durable, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

package io.superdurable.dex.integ;

import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PullWorkerOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.Worker;
import io.superdurable.dex.WorkerOptions;
import io.superdurable.dex.WaitForAttributeOptions;
import io.superdurable.dex.shared.MyDependencyService;
import io.superdurable.dex.products.engagement.EngagementFlow;
import io.superdurable.dex.products.dealdsl.DealDSLFlow;
import io.superdurable.dex.products.jobpost.JobPostingFlow;
import io.superdurable.dex.products.microservices.OrchestrationFlow;
import io.superdurable.dex.products.moneytransfer.MoneyTransferFlow;
import io.superdurable.dex.products.orderprocessing.OrderProcessingFlow;
import io.superdurable.dex.patterns.entityflow.CustomerAccountFlow;
import io.superdurable.dex.patterns.entityflow.FakeAccountArchive;
import io.superdurable.dex.patterns.failfast.ExpenseReimbursementFlow;
import io.superdurable.dex.patterns.failfast.FakePaymentProvider;
import io.superdurable.dex.patterns.polling.FakeJobService;
import io.superdurable.dex.patterns.polling.PollingFlow;
import io.superdurable.dex.patterns.pollingwithtimer.PollingWithTimerFlow;
import io.superdurable.dex.primitives.channel.ChannelFlow;
import io.superdurable.dex.primitives.rpccancelingsteps.ReportGenerationFlow;
import io.superdurable.dex.products.customerrefund.CustomerRefundConfig;
import io.superdurable.dex.products.customerrefund.CustomerRefundFlow;
import io.superdurable.dex.primitives.step.RetryingFailureFlow;
import io.superdurable.dex.primitives.stream.StreamFlow;
import io.superdurable.dex.products.subscription.SubscriptionFlow;
import io.superdurable.dex.products.signup.UserOnboardingFlow;

import org.springframework.beans.factory.ObjectProvider;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Predicate;
import java.util.function.Supplier;

final class IntegEnvironment implements AutoCloseable {
    private static final long CACHE_SIZE_BYTES = 64L * 1024L * 1024L;
    private static final AtomicLong FLOW_COUNTER = new AtomicLong();

    private final Path cacheDirectory;
    private final BlobCache blobCache;
    private final Worker worker;
    private final Thread workerThread;
    private final AtomicReference<Throwable> workerFailure;
    private final Client client;
    private final MoneyTransferFlow moneyTransferFlow;
    private final OrderProcessingFlow orderProcessingFlow;
    private final EngagementFlow engagementFlow;
    private final DealDSLFlow dealDSLFlow;
    private final JobPostingFlow jobPostingFlow;
    private final OrchestrationFlow orchestrationFlow;
    private final RetryingFailureFlow retryingFailureFlow;
    private final ChannelFlow channelFlow;
    private final StreamFlow streamFlow;
    private final SubscriptionFlow subscriptionFlow;
    private final UserOnboardingFlow userOnboardingFlow;
    private final FakeJobService fakeJobService;
    private final PollingFlow pollingFlow;
    private final PollingWithTimerFlow pollingWithTimerFlow;
    private final FakePaymentProvider fakePaymentProvider;
    private final ExpenseReimbursementFlow expenseReimbursementFlow;
    private final ReportGenerationFlow reportGenerationFlow;
    private final CustomerRefundFlow customerRefundFlow;
    private final Path customerRefundLedgerDirectory;
    private final WorkflowPatternFlows workflowPatternFlows;
    private final FakeAccountArchive accountArchive;
    private final CustomerAccountFlow customerAccountFlow;

    private IntegEnvironment(
            final Path cacheDirectory,
            final BlobCache blobCache,
            final Worker worker,
            final Thread workerThread,
            final AtomicReference<Throwable> workerFailure,
            final Client client,
            final MoneyTransferFlow moneyTransferFlow,
            final OrderProcessingFlow orderProcessingFlow,
            final EngagementFlow engagementFlow,
            final DealDSLFlow dealDSLFlow,
            final JobPostingFlow jobPostingFlow,
            final OrchestrationFlow orchestrationFlow,
            final RetryingFailureFlow retryingFailureFlow,
            final ChannelFlow channelFlow,
            final StreamFlow streamFlow,
            final SubscriptionFlow subscriptionFlow,
            final UserOnboardingFlow userOnboardingFlow,
            final FakeJobService fakeJobService,
            final PollingFlow pollingFlow,
            final PollingWithTimerFlow pollingWithTimerFlow,
            final FakePaymentProvider fakePaymentProvider,
            final ExpenseReimbursementFlow expenseReimbursementFlow,
            final ReportGenerationFlow reportGenerationFlow,
            final CustomerRefundFlow customerRefundFlow,
            final Path customerRefundLedgerDirectory,
            final WorkflowPatternFlows workflowPatternFlows,
            final FakeAccountArchive accountArchive,
            final CustomerAccountFlow customerAccountFlow) {
        this.cacheDirectory = cacheDirectory;
        this.blobCache = blobCache;
        this.worker = worker;
        this.workerThread = workerThread;
        this.workerFailure = workerFailure;
        this.client = client;
        this.moneyTransferFlow = moneyTransferFlow;
        this.orderProcessingFlow = orderProcessingFlow;
        this.engagementFlow = engagementFlow;
        this.dealDSLFlow = dealDSLFlow;
        this.jobPostingFlow = jobPostingFlow;
        this.orchestrationFlow = orchestrationFlow;
        this.retryingFailureFlow = retryingFailureFlow;
        this.channelFlow = channelFlow;
        this.streamFlow = streamFlow;
        this.subscriptionFlow = subscriptionFlow;
        this.userOnboardingFlow = userOnboardingFlow;
        this.fakeJobService = fakeJobService;
        this.pollingFlow = pollingFlow;
        this.pollingWithTimerFlow = pollingWithTimerFlow;
        this.fakePaymentProvider = fakePaymentProvider;
        this.expenseReimbursementFlow = expenseReimbursementFlow;
        this.reportGenerationFlow = reportGenerationFlow;
        this.customerRefundFlow = customerRefundFlow;
        this.customerRefundLedgerDirectory = customerRefundLedgerDirectory;
        this.workflowPatternFlows = workflowPatternFlows;
        this.accountArchive = accountArchive;
        this.customerAccountFlow = customerAccountFlow;
    }

    static IntegEnvironment start() throws IOException {
        final String serverAddress = System.getenv().getOrDefault(
                "DEX_FLOW_SERVICE_ADDRESS",
                "127.0.0.1:8801");
        final MyDependencyService service = new MyDependencyService();
        final MoneyTransferFlow moneyTransferFlow = new MoneyTransferFlow(service);
        final OrderProcessingFlow orderProcessingFlow = new OrderProcessingFlow(service);
        final EngagementFlow engagementFlow = new EngagementFlow(service);
        final DealDSLFlow dealDSLFlow = new DealDSLFlow();
        final JobPostingFlow jobPostingFlow = new JobPostingFlow(service);
        final OrchestrationFlow orchestrationFlow = new OrchestrationFlow(service);
        final RetryingFailureFlow retryingFailureFlow = new RetryingFailureFlow();
        final ChannelFlow channelFlow = new ChannelFlow();
        final StreamFlow streamFlow = new StreamFlow();
        final SubscriptionFlow subscriptionFlow = new SubscriptionFlow(service);
        final UserOnboardingFlow userOnboardingFlow = new UserOnboardingFlow(service);
        final FakeJobService fakeJobService = new FakeJobService();
        final PollingFlow pollingFlow = new PollingFlow(fakeJobService);
        final PollingWithTimerFlow pollingWithTimerFlow = new PollingWithTimerFlow(fakeJobService);
        final FakePaymentProvider fakePaymentProvider = new FakePaymentProvider();
        final ExpenseReimbursementFlow expenseReimbursementFlow =
                new ExpenseReimbursementFlow(fakePaymentProvider);
        final ReportGenerationFlow reportGenerationFlow = new ReportGenerationFlow();
        final FakeAccountArchive accountArchive = new FakeAccountArchive();
        final CustomerAccountFlow customerAccountFlow = new CustomerAccountFlow(accountArchive);
        final Path customerRefundLedgerDirectory =
                Files.createTempDirectory("dex-java-examples-customer-refund-");
        final CustomerRefundFlow customerRefundFlow =
                CustomerRefundConfig.newSharedRefundFlow(customerRefundLedgerDirectory);
        // The Client depends on the Registry, so Flows that call it resolve it lazily.
        final AtomicReference<Client> clientReference = new AtomicReference<Client>();
        final WorkflowPatternFlows workflowPatternFlows =
                new WorkflowPatternFlows(new ObjectProvider<Client>() {
                    @Override
                    public Client getObject() {
                        final Client client = clientReference.get();
                        if (client == null) {
                            throw new IllegalStateException("integ Client is not started");
                        }
                        return client;
                    }
                });
        final List<Flow<?>> flows = new ArrayList<Flow<?>>(Arrays.<Flow<?>>asList(
                moneyTransferFlow,
                orderProcessingFlow,
                engagementFlow,
                dealDSLFlow,
                jobPostingFlow,
                orchestrationFlow,
                retryingFailureFlow,
                channelFlow,
                streamFlow,
                subscriptionFlow,
                userOnboardingFlow,
                pollingFlow,
                pollingWithTimerFlow,
                expenseReimbursementFlow,
                reportGenerationFlow,
                customerRefundFlow,
                customerAccountFlow));
        flows.addAll(workflowPatternFlows.all());
        flows.addAll(ConditionOrderIntegTest.conditionOrderProbeFlows());
        flows.addAll(OfferResponseWindowIntegTest.offerResponseWindowProbeFlows());
        flows.add(LockedDecisionRoundsIntegTest.claimDecisionProbeFlow());

        final Path cacheDirectory = Files.createTempDirectory("dex-java-examples-integ-");
        final Registry registry = new Registry(flows);
        final BlobCache blobCache = BlobCache.open(new BlobCacheConfig(
                cacheDirectory.toString(),
                CACHE_SIZE_BYTES));
        final Worker worker = new Worker(
                registry,
                blobCache,
                WorkerOptions.newBuilder()
                        .serverAddress(serverAddress)
                        .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(64).build())
                        .build());
        final AtomicReference<Throwable> workerFailure = new AtomicReference<Throwable>();
        final Thread workerThread = new Thread(() -> {
            try {
                worker.start();
            } catch (final Throwable failure) {
                workerFailure.set(failure);
            }
        }, "dex-java-examples-integ-worker");
        workerThread.setDaemon(true);
        workerThread.start();
        awaitPullWorkerRegistration(worker, workerFailure);
        final Client client = new Client(
                registry,
                blobCache,
                new ClientOptions(serverAddress));
        clientReference.set(client);
        return new IntegEnvironment(
                cacheDirectory,
                blobCache,
                worker,
                workerThread,
                workerFailure,
                client,
                moneyTransferFlow,
                orderProcessingFlow,
                engagementFlow,
                dealDSLFlow,
                jobPostingFlow,
                orchestrationFlow,
                retryingFailureFlow,
                channelFlow,
                streamFlow,
                subscriptionFlow,
                userOnboardingFlow,
                fakeJobService,
                pollingFlow,
                pollingWithTimerFlow,
                fakePaymentProvider,
                expenseReimbursementFlow,
                reportGenerationFlow,
                customerRefundFlow,
                customerRefundLedgerDirectory,
                workflowPatternFlows,
                accountArchive,
                customerAccountFlow);
    }

    Client client() {
        return client;
    }

    MoneyTransferFlow moneyTransferFlow() {
        return moneyTransferFlow;
    }

    OrderProcessingFlow orderProcessingFlow() {
        return orderProcessingFlow;
    }

    EngagementFlow engagementFlow() {
        return engagementFlow;
    }

    DealDSLFlow dealDSLFlow() {
        return dealDSLFlow;
    }

    JobPostingFlow jobPostingFlow() {
        return jobPostingFlow;
    }

    OrchestrationFlow orchestrationFlow() {
        return orchestrationFlow;
    }

    RetryingFailureFlow retryingFailureFlow() {
        return retryingFailureFlow;
    }

    ChannelFlow channelFlow() {
        return channelFlow;
    }

    StreamFlow streamFlow() {
        return streamFlow;
    }

    SubscriptionFlow subscriptionFlow() {
        return subscriptionFlow;
    }

    UserOnboardingFlow userOnboardingFlow() {
        return userOnboardingFlow;
    }

    FakeJobService fakeJobService() {
        return fakeJobService;
    }

    PollingFlow pollingFlow() {
        return pollingFlow;
    }

    PollingWithTimerFlow pollingWithTimerFlow() {
        return pollingWithTimerFlow;
    }

    FakePaymentProvider fakePaymentProvider() {
        return fakePaymentProvider;
    }

    ExpenseReimbursementFlow expenseReimbursementFlow() {
        return expenseReimbursementFlow;
    }

    CustomerAccountFlow customerAccountFlow() {
        return customerAccountFlow;
    }

    FakeAccountArchive accountArchive() {
        return accountArchive;
    }

    ReportGenerationFlow reportGenerationFlow() {
        return reportGenerationFlow;
    }

    CustomerRefundFlow customerRefundFlow() {
        return customerRefundFlow;
    }

    Path customerRefundLedgerDirectory() {
        return customerRefundLedgerDirectory;
    }

    <F extends Flow<?>> F workflowPatternFlow(final Class<F> flowClass) {
        return workflowPatternFlows.flow(flowClass);
    }

    StartFlowOptions startOptions() {
        return StartFlowOptions.newBuilder().timeout(Duration.ofHours(1)).build();
    }

    String newFlowId(final String prefix) {
        return prefix + "-" + System.nanoTime() + "-" + FLOW_COUNTER.incrementAndGet();
    }

    <T> T awaitAttribute(
            final String flowId,
            final io.superdurable.dex.Attribute<T> attribute,
            final T expected,
            final Duration timeout) throws InterruptedException {
        return client.waitForAttributeMatch(
                flowId,
                attribute,
                io.superdurable.dex.AttributeMatch.equalTo(expected),
                WaitForAttributeOptions.newBuilder().requestTimeout(timeout).build());
    }

    <T> T awaitCondition(
            final Supplier<T> supplier,
            final Predicate<T> predicate,
            final Duration timeout,
            final String message) throws InterruptedException {
        final long deadline = System.nanoTime() + timeout.toNanos();
        T value = null;
        while (System.nanoTime() < deadline) {
            value = supplier.get();
            if (value != null && predicate.test(value)) {
                return value;
            }
            Thread.sleep(200L);
        }
        throw new AssertionError(message + " last=" + value);
    }

    @Override
    public void close() throws InterruptedException, IOException {
        client.close();
        worker.close();
        workerThread.join(10_000L);
        blobCache.close();
        deleteRecursively(cacheDirectory);
        deleteRecursively(customerRefundLedgerDirectory);
        final Throwable failure = workerFailure.get();
        if (failure != null) {
            throw new IllegalStateException("Java examples integ Worker failed", failure);
        }
    }

    private static void awaitPullWorkerRegistration(
            final Worker worker,
            final AtomicReference<Throwable> workerFailure) throws IOException {
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
        } catch (final InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IOException("interrupted waiting for Java examples integ pull Worker", interrupted);
        } catch (final TimeoutException timeout) {
            final IOException notReady =
                    new IOException("Java examples integ pull Worker did not register", timeout);
            final Throwable failure = workerFailure.get();
            if (failure != null) {
                notReady.addSuppressed(failure);
            }
            throw notReady;
        }
    }

    private static void deleteRecursively(final Path path) throws IOException {
        if (path == null || !Files.exists(path)) {
            return;
        }
        Files.walk(path)
                .sorted(Comparator.reverseOrder())
                .forEach(entry -> {
                    try {
                        Files.deleteIfExists(entry);
                    } catch (final IOException ignored) {
                        // best-effort cleanup of temp cache
                    }
                });
    }
}
